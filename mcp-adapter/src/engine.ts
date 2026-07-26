import * as cheerio from "cheerio";
import { Session } from "./http.js";
import { textOf } from "./sanitize.js";
import type { Artifact } from "./auth.js";
import type { AdapterConfig, ReadTool, WriteTool } from "./config.js";

/** A tool-level failure the server surfaces to the model as an error result. */
export class ToolError extends Error {}

/**
 * The forwarded session is invalid/expired — Meridian bounced us to /login. The message
 * carries a `401 unauthorized` marker so DioscHub's `classifyMcpError` routes it to AUTH
 * (recoverable → mid-turn re-auth interrupt), not a hard failure.
 */
export class AuthError extends ToolError {
  constructor(detail: string) {
    super(`401 unauthorized: ${detail}`);
  }
}

/**
 * The session is valid but not permitted for this operation (Meridian's REST/`@ResponseBody`
 * surface answers 403). The `403 forbidden` marker routes it to FORBIDDEN — a terminal config
 * error the hub does NOT re-auth (a fresh token resolves to the same identity). Note: the MVC
 * views this adapter drives express denial as an empty *panel*, not a 403 — so RBAC denial on a
 * read is a legitimate empty result, and this only fires if a legacy 403 body is seen.
 */
export class ForbiddenError extends ToolError {
  constructor(detail: string) {
    super(`403 forbidden: ${detail}`);
  }
}

/** A read row: its sanitized `summary` plus any exact handle fields (id, or empId+week, …). */
export interface Row {
  summary: string;
  [field: string]: string;
}

/** Replace `${name}` in a template with args. Reads encode (path segments + query values);
 *  writes don't (ids are simple business keys already safe in a path). */
function fill(tpl: string, args: Record<string, string>, encode = false): string {
  return tpl.replace(/\$\{(\w+)\}/g, (_, k: string) => {
    const v = args[k] ?? "";
    return encode ? encodeURIComponent(v) : v;
  });
}

/** Meridian's AuthInterceptor 302-redirects any not-signed-in request to /login. That is
 *  the app's own "your session is invalid" signal — the 401 seam for the whole adapter. */
function isLoginRedirect(res: { status: number; location: string | null }): boolean {
  return res.status === 302 && (res.location ?? "").replace(/\?.*$/, "").endsWith("/login");
}

/**
 * The generic HTML front-door. It speaks the legacy app's own HTTP + HTML protocol
 * (as a logged-in user), so the app's native RBAC gates every action for free — the
 * write handle for a row only exists in the HTML when this session is allowed to act.
 */
export class FrontDoor {
  readonly session: Session;
  private persona: string | null = null;

  constructor(private cfg: AdapterConfig) {
    this.session = new Session(cfg.baseUrl);
  }

  /**
   * Establish the caller's session from a resolved BYOA artifact.
   *   - `session:` — PASS-THROUGH: seed the forwarded `meridian_device`; the visitor is
   *     already signed in server-side, so we act as them with no credentials of our own.
   *   - `persona:` — DEV EXCHANGE: mint a fresh signed-in session via passwordless login.
   * In production only the `session:` path runs (the hub forwards the real cookie); the
   * persona path exists for local/demo drives where there's no browser session to capture.
   */
  async authenticate(artifact: Artifact): Promise<void> {
    if (artifact.mode === "grant") {
      // PRODUCTION: present the scoped grant on the machine-auth header. The adapter
      // holds no cookie and no signing secret — Meridian verifies + scopes the grant.
      if (!artifact.value) throw new AuthError("empty grant artifact");
      this.session.seedHeader(Session.GRANT_HEADER, artifact.value);
      this.persona = "grant";
      return;
    }

    // DEV/TEST ONLY: passwordless persona login. Fail-closed — this impersonation
    // primitive is refused unless explicitly enabled, so a stray hub config can
    // never turn the deployed adapter into "act as anyone".
    if (process.env.MERIDIAN_ALLOW_PERSONA !== "true") {
      throw new AuthError("persona login disabled; a grant artifact is required");
    }
    await this.session.get("/login"); // DeviceFilter mints meridian_device here
    const r = await this.session.post("/login", { userId: artifact.value });
    // doLogin redirects to `/` on success, `/login?error` on an unknown user.
    if (r.status !== 302 || (r.location ?? "").includes("/login")) {
      throw new AuthError(`login as '${artifact.value}' failed (HTTP ${r.status})`);
    }
    this.persona = artifact.value;
  }

  /** Persona-login convenience for direct-engine drivers (verify.ts). */
  bootstrap(persona: string): Promise<void> {
    return this.authenticate({ mode: "persona", value: persona });
  }

  async read(tool: ReadTool, args: Record<string, string> = {}): Promise<Row[]> {
    const path = fill(tool.path, args, true);
    const res = await this.session.get(path);
    const { status, body } = res;
    if (isLoginRedirect(res)) throw new AuthError(`${tool.name}: session not signed in (bounced to /login)`);
    if (status === 403) throw new ForbiddenError(`${tool.name}: assistant scope does not permit this read`);
    if (status !== 200) throw new ToolError(`${tool.name}: GET ${path} → HTTP ${status}`);

    const $ = cheerio.load(body);
    const anchors = $(tool.row.anchor).toArray();

    if (anchors.length === 0) {
      if (tool.emptyMarkers?.some((m) => body.includes(m))) return [];
      throw new ToolError(
        `${tool.name}: 0 rows matched '${tool.row.anchor}' and no empty-marker present — ` +
          `page shape changed or the session lost its identity.`,
      );
    }

    return anchors.map((a) => {
      const $a = $(a);
      const container = tool.row.container ? $a.closest(tool.row.container) : $a;
      const node = container.length ? container : $a;
      const row: Row = { summary: textOf(node) };
      for (const [key, f] of Object.entries(tool.fields.handle ?? {})) {
        const el = f.selector ? $a.find(f.selector).first() : $a;
        if (f.text) {
          row[key] = el.text().replace(/\s+/g, " ").trim();
        } else {
          const raw = el.attr(f.attr ?? "") ?? "";
          row[key] = f.extract ? (raw.match(new RegExp(f.extract))?.[1] ?? "") : raw.trim();
        }
      }
      return row;
    });
  }

  async write(tool: WriteTool, args: Record<string, string>): Promise<{ ok: boolean; id: string; created?: string }> {
    const path = fill(tool.path, args);

    const form: Record<string, string> = { ...tool.form };
    for (const [k, spec] of Object.entries(tool.args)) {
      if (spec.inPath || args[k] == null) continue;
      if (spec.expandJson) {
        // The arg is a JSON object of dynamic per-item fields — expand to <prefix><key>=<value>.
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(args[k]);
        } catch {
          throw new ToolError(`${tool.name}: argument '${k}' must be a JSON object, e.g. {"exec": 4}`);
        }
        for (const [key, val] of Object.entries(obj)) form[spec.expandJson.prefix + key] = String(val);
      } else {
        form[k] = args[k];
      }
    }

    // Generic CSRF harvest — no-op for Meridian.
    if (tool.csrf?.harvestFrom) {
      const { body } = await this.session.get(tool.csrf.harvestFrom);
      const token = cheerio.load(body)(tool.csrf.selector).attr(tool.csrf.attr ?? "value");
      if (token) form[tool.csrf.field] = token;
    }

    const r = await this.session.post(path, form);
    // A successful write 302s back to its list; a lost session 302s to /login. Split them.
    if (isLoginRedirect(r)) throw new AuthError(`${tool.name}: session not signed in (bounced to /login)`);
    if (r.status === 403) throw new ForbiddenError(`${tool.name}: assistant scope does not permit this write`);
    if (r.status !== 302 && r.status !== 200) {
      throw new ToolError(`${tool.name}: POST ${path} → HTTP ${r.status}`);
    }

    // Creates that 302 to the new entity's page: lift the new id out of the Location.
    let created: string | undefined;
    if (tool.returns && r.location) {
      created = r.location.match(new RegExp(tool.returns.fromLocation))?.[1];
    }

    // Post-write proof: re-run the associated read and assert this row's handle is gone.
    if (tool.verify) {
      const rt = this.cfg.readTools.find((t) => t.name === tool.verify!.via);
      if (!rt) throw new ToolError(`${tool.name}: verify read-tool '${tool.verify.via}' not found`);
      // Pass the write's args through — the verify read may need them (e.g. a caseId in its path).
      const rows = await this.read(rt, args);
      const handle = Object.fromEntries(tool.handle.map((k) => [k, args[k]]));
      if (rows.some((row) => tool.handle.every((k) => row[k] === args[k]))) {
        throw new ToolError(`${tool.name}: write did not take — handle ${JSON.stringify(handle)} still present.`);
      }
    }

    return created !== undefined
      ? { ok: true, id: tool.handle.map((k) => args[k]).join("/"), created }
      : { ok: true, id: tool.handle.map((k) => args[k]).join("/") };
  }
}
