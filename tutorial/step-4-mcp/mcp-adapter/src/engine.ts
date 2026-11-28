import * as cheerio from "cheerio";
import { Session } from "./http.js";
import { textOf } from "./sanitize.js";
import { signIn } from "./login.js";
import type { AdapterConfig, ReadTool, WriteTool } from "./config.js";

/** A tool-level failure the server surfaces to the model as an error result. */
export class ToolError extends Error {}

/**
 * The bound session is invalid or expired: Meridian bounced us to /login before doing anything.
 * The MCP server turns it into the framework's ReauthRequired, so the call answers HTTP 401 and
 * the hub re-binds and sends the call again.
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

const squash = (t: string) => t.replace(/\s+/g, " ").trim();

/** Meridian's AuthInterceptor 302-redirects any not-signed-in request to /login. That is
 *  the app's own "your session is invalid" signal — the 401 seam for the whole adapter. */
function isLoginRedirect(res: { status: number; location: string | null }): boolean {
  return res.status === 302 && (res.location ?? "").replace(/\?.*$/, "").endsWith("/login");
}

/**
 * The native auth artifact a bind carries for one Meridian user: the value of their signed-in
 * `meridian_device` cookie. The host app's bind endpoint sends it for a real user; the test
 * users `login` makes one by signing in. It is a credential: it lives only in the MCP server's
 * store and in this session's cookie jar, never in a tool result or a log line.
 */
export interface MeridianAuth {
  device: string;
}

/**
 * The generic HTML front-door. It speaks the legacy app's own HTTP + HTML protocol
 * (as a logged-in user), so the app's native RBAC gates every action for free — the
 * write handle for a row only exists in the HTML when this session is allowed to act.
 */
export class FrontDoor {
  readonly session: Session;

  constructor(
    private cfg: AdapterConfig,
    signal?: AbortSignal,
  ) {
    this.session = new Session(cfg.baseUrl, signal);
  }

  /**
   * Act as the user whose signed-in device cookie the bind carried. The adapter holds no
   * credentials of its own: an invalid or expired cookie makes Meridian bounce to /login,
   * which the read/write paths turn into an AuthError (the server answers that with a re-bind).
   */
  authenticate(auth: MeridianAuth): void {
    if (!auth || typeof auth.device !== "string" || !auth.device) throw new AuthError("no session in the bind");
    this.session.seedCookie(Session.DEVICE_COOKIE, auth.device);
  }

  /** Direct-engine drivers (verify.ts): sign in as a demo user the way the login page does, on
   *  this session's device (so a second call switches user within the same workspace). */
  async bootstrap(userId: string): Promise<void> {
    await signIn(this.session, { userId });
  }

  async read(tool: ReadTool, args: Record<string, string> = {}): Promise<Row[]> {
    const path = fill(tool.path, args, true);
    const res = await this.session.get(path);
    const { status, body } = res;
    if (isLoginRedirect(res)) throw new AuthError(`${tool.name}: session not signed in (bounced to /login)`);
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

    const rows = anchors.map((a) => {
      const $a = $(a);
      const container = tool.row.container ? $a.closest(tool.row.container) : $a;
      const node = container.length ? container : $a;
      const row: Row = { summary: textOf(node) };
      for (const [key, f] of Object.entries(tool.fields.handle ?? {})) {
        const el = f.selector ? $a.find(f.selector).first() : $a;
        if (f.label !== undefined) {
          const scope = f.selector ? el : $a;
          const lab = scope.find("*").filter((_, n) => $(n).children().length === 0 && squash($(n).text()) === f.label).first();
          const text = squash(lab.next().text());
          row[key] = f.extract ? (text.match(new RegExp(f.extract))?.[1] ?? "") : text;
        } else if (f.text) {
          const text = squash(el.text());
          row[key] = f.extract ? (text.match(new RegExp(f.extract))?.[1] ?? "") : text;
        } else {
          const raw = el.attr(f.attr ?? "") ?? "";
          row[key] = f.extract ? (raw.match(new RegExp(f.extract))?.[1] ?? "") : raw.trim();
        }
      }
      return row;
    });
    // Get-by-id reads over a list page: keep only the rows whose handle equals the call's args.
    return tool.match ? rows.filter((row) => tool.match!.every((k) => row[k] === args[k])) : rows;
  }

  /**
   * A `single` read: one record for the entity the args name. Holds the args the tool declares,
   * then the handle fields, then the summary. Throws a ToolError when the page has no such record.
   */
  async readRecord(tool: ReadTool, args: Record<string, string> = {}): Promise<Record<string, unknown>> {
    const rows = await this.read(tool, args);
    const key = Object.fromEntries(Object.keys(tool.args ?? {}).filter((k) => k in args).map((k) => [k, args[k]]));
    if (tool.rowsAs) return { ...key, [tool.rowsAs]: rows };
    if (rows.length === 0) {
      throw new ToolError(`${tool.name}: not found: no record for ${JSON.stringify(key)} (or the caller may not see it)`);
    }
    const { summary, ...fields } = rows[0];
    return { ...key, ...fields, summary };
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
      let rows: Row[];
      try {
        rows = await this.read(rt, args);
      } catch (e) {
        // The POST already went through: a lost session now must not ask for a re-bind and a re-run.
        if (e instanceof AuthError) throw new ToolError(`${tool.name}: could not check the write: ${e.message}`);
        throw e;
      }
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
