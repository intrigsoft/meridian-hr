/**
 * Hub-faithful end-to-end verification of the transport + BYOA seam, on the
 * scoped-GRANT model.
 *
 * Boots the REAL framework server (@intrigsoft/dioschub-mcp-server) and talks to it
 * with a real MCP Client — one throwaway transport per call — exactly like DioscHub's
 * connect-per-call client. Each bind carries a `grant:<jwt>` (the scoped delegation
 * token Meridian mints); a capturing fake hub records the handle-JWT the framework
 * mints, and the tool call carries THAT handle. It proves:
 *
 *   1. tools/list over Streamable HTTP.
 *   2. Grant identity is per-call: an HR grant sees the pending queue, an employee
 *      grant sees none — RBAC rides the grant's `sub`.
 *   3. SCOPE is enforced: a read-only grant is refused a write (403 → forbidden marker).
 *   4. A tampered/expired grant is refused (401 marker → hub re-auth), never a crash.
 *
 * Requires a Meridian app whose MERIDIAN_DIOSC_GRANT_SECRET matches GRANT_SECRET below
 * (run locally: MERIDIAN_DIOSC_GRANT_SECRET=... ./gradlew bootRun, then point
 * MERIDIAN_BASE_URL at it). We mint grants here with the shared secret to stand in for
 * the app's bind endpoint — the adapter itself never holds the secret.
 */
import type { AddressInfo } from "node:net";
import type { Server as HttpServer } from "node:http";
import { createHmac, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createMcpServer, type HubBinder } from "@intrigsoft/dioschub-mcp-server";
import { registerMeridianTools } from "../src/mcp-server.js";
import { config } from "../src/config.js";

const ADMIN_KEY = "verify-admin-key";
const JWT_SECRET = "verify-jwt-secret";
// Must match the app's MERIDIAN_DIOSC_GRANT_SECRET.
const GRANT_SECRET = process.env.MERIDIAN_DIOSC_GRANT_SECRET ?? "verify-grant-secret";
const AUD = "meridian-assistant";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

const b64url = (b: Buffer | string) =>
  Buffer.from(b).toString("base64url");

/** Mint a grant ARTIFACT (`grant:<jwt>`) exactly as the app's AssistantGrant does (HS256, same claims). */
function mintGrant(sub: string, dev: string, scope: string, opts: { ttlSec?: number; tamper?: boolean } = {}): string {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const now = Math.floor(Date.now() / 1000);
  const ttl = opts.ttlSec ?? 3600;
  const payload = b64url(JSON.stringify({ sub, dev, scope, aud: AUD, iat: now, exp: now + ttl, jti: randomUUID() }));
  const signingInput = `${header}.${payload}`;
  let sig = b64url(createHmac("sha256", GRANT_SECRET).update(signingInput).digest());
  if (opts.tamper) sig = sig.slice(0, -2) + (sig.endsWith("AA") ? "BB" : "AA");
  return `grant:${signingInput}.${sig}`;
}

function capturingHub(): HubBinder & { lastToken(): string } {
  let last = "";
  return {
    async bind(_c, token) { last = token; },
    lastToken() { if (!last) throw new Error("hub.bind was never called"); return last; },
  };
}

async function bindAndCall(
  url: string, hub: ReturnType<typeof capturingHub>, artifact: string, name: string, args: Record<string, string> = {},
) {
  const bindRes = await fetch(`${url}/bind`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
    body: JSON.stringify({ connectionId: `conn-${randomUUID().slice(0, 8)}`, artifacts: artifact }),
  });
  assert(bindRes.status === 200, `bind failed (HTTP ${bindRes.status})`);
  const token = hub.lastToken();
  const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: "verify-hub", version: "1.0.0" });
  await client.connect(transport);
  try {
    const res = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean; content: { type: string; text: string }[];
    };
    return { isError: !!res.isError, text: res.content?.[0]?.text ?? "" };
  } finally {
    await client.close();
  }
}

/** Mint a real device workspace on the app (GET /login sets meridian_device). */
async function mintDevice(): Promise<string> {
  const base = config.baseUrl.replace(/\/$/, "");
  const g = await fetch(`${base}/login`, { redirect: "manual" });
  const setCookie = (g.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
  const dev = setCookie.map((c) => c.split(";")[0]).find((p) => p.startsWith("meridian_device="))?.split("=")[1];
  assert(!!dev, "could not mint a meridian_device workspace from /login");
  return dev!;
}

async function main(): Promise<void> {
  const hub = capturingHub();
  const server = createMcpServer<string>({ name: "meridian-hr", adminKey: ADMIN_KEY, jwtSecrets: JWT_SECRET, hubClient: hub });
  registerMeridianTools(server);
  const http: HttpServer = await new Promise((resolve) => { const s = server.listen(0, () => resolve(s)); });
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  console.log(`Booted MCP at ${url}/mcp  ·  target app: ${config.baseUrl}\n`);

  try {
    const dev = await mintDevice(); // the "human's" sandbox the grant binds to

    // 1. tools/list
    const listRes = await bindAndCall(url, hub, mintGrant("priya.nair", dev, "read write"), "search_directory", { q: "a" });
    assert(!listRes.isError, `warm-up read errored: ${listRes.text}`);
    console.log(`[grant priya.nair · read write] search_directory ok`);

    // 2. Grant identity drives RBAC
    const hr = await bindAndCall(url, hub, mintGrant("priya.nair", dev, "read write"), "list_pending_approvals");
    assert(!hr.isError, `HR read errored: ${hr.text}`);
    const hrRows = JSON.parse(hr.text) as unknown[];
    console.log(`[grant priya.nair]  list_pending_approvals → ${hrRows.length} row(s)`);
    assert(hrRows.length > 0, "HR grant should see a pending queue");

    const emp = await bindAndCall(url, hub, mintGrant("sarah.chen", dev, "read write"), "list_pending_approvals");
    assert(!emp.isError, `employee read errored: ${emp.text}`);
    assert((JSON.parse(emp.text) as unknown[]).length === 0, "employee grant queue must be empty (RBAC on grant.sub)");
    console.log(`[grant sarah.chen]  list_pending_approvals → 0 row(s) (RBAC)`);

    // 3. SCOPE enforcement: a read-only grant is refused a write (403 → forbidden marker)
    const roWrite = await bindAndCall(url, hub, mintGrant("priya.nair", dev, "read"), "approve_leave", { id: "R-1048" });
    console.log(`[grant priya.nair · read ONLY]  approve_leave → isError=${roWrite.isError}  "${roWrite.text.slice(0, 70)}…"`);
    assert(roWrite.isError, "a read-only grant must be refused a write");
    assert(roWrite.text.includes("403 forbidden"), "scope denial must carry the 403 marker (FORBIDDEN, terminal)");

    // read-only grant is still allowed to READ
    const roRead = await bindAndCall(url, hub, mintGrant("priya.nair", dev, "read"), "list_pending_approvals");
    assert(!roRead.isError, `read-only grant should still read: ${roRead.text}`);
    console.log(`[grant priya.nair · read ONLY]  list_pending_approvals ok`);

    // 4. Tampered grant → refused with the 401 marker (hub re-auth), never a crash
    const bad = await bindAndCall(url, hub, mintGrant("priya.nair", dev, "read write", { tamper: true }), "list_pending_approvals");
    console.log(`[grant tampered]     → isError=${bad.isError}  "${bad.text.slice(0, 60)}…"`);
    assert(bad.isError, "a tampered grant must be an error");
    assert(bad.text.includes("401 unauthorized"), "tampered grant must carry the 401 marker for hub AUTH classification");

    // expired grant → refused
    const exp = await bindAndCall(url, hub, mintGrant("priya.nair", dev, "read write", { ttlSec: -10 }), "list_pending_approvals");
    assert(exp.isError && exp.text.includes("401 unauthorized"), "an expired grant must be refused with the 401 marker");
    console.log(`[grant expired]      → refused (401)`);

    console.log("\n✅ grant transport + scope + BYOA seam verified end-to-end");
  } finally {
    await new Promise<void>((r) => http.close(() => r()));
  }
}

main().catch((e) => { console.error(`\n❌ ${(e as Error).message}`); process.exit(1); });
