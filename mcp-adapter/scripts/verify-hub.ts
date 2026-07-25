/**
 * Hub-faithful end-to-end verification of the transport + BYOA seam.
 *
 * Unlike verify.ts (which drives the engine directly), this boots the REAL
 * framework server (@intrigsoft/dioschub-mcp-server) and talks to it with a real
 * MCP Client — one throwaway transport per call — which is exactly how DioscHub's
 * connect-per-call client behaves (MCP spec 2025-11-25). It proves:
 *
 *   1. tools/list is served over Streamable HTTP.
 *   2. Identity is per-call: the SAME tool returns HR's queue under one identity and an empty
 *      queue under an employee's — RBAC rides the bound artifact, nothing is shared server-side.
 *   3. `session:<meridian_device>` PASS-THROUGH works: a real signed-in device cookie,
 *      forwarded verbatim, acts as that user with no adapter-held credentials.
 *   4. An invalid artifact surfaces as an isError result carrying the `401 unauthorized`
 *      marker DioscHub classifies as AUTH (→ mid-turn re-auth), not a hard crash.
 *
 * The framework does the OAuth-style exchange: we bind each artifact via POST /bind
 * (a capturing fake hub records the minted handle-JWT), then call carrying THAT
 * handle — never the raw artifact. That mirrors production, where the hub only
 * ever holds the opaque handle.
 */
import type { AddressInfo } from "node:net";
import type { Server as HttpServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createMcpServer, type HubBinder } from "@intrigsoft/dioschub-mcp-server";
import { registerMeridianTools } from "../src/mcp-server.js";
import { config } from "../src/config.js";

const ADMIN_KEY = "verify-admin-key";
const JWT_SECRET = "verify-jwt-secret";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
}

/** A capturing fake of the framework's HubBinder — records the minted handle per bind. */
function capturingHub(): HubBinder & { lastToken(): string } {
  let last = "";
  return {
    async bind(_connectionId, token) {
      last = token;
    },
    lastToken() {
      if (!last) throw new Error("hub.bind was never called");
      return last;
    },
  };
}

/** Bind an artifact (→ handle-JWT) and run one connect-per-call round trip carrying the handle. */
async function bindAndCall(
  url: string,
  hub: ReturnType<typeof capturingHub>,
  artifact: string,
  name: string,
  args: Record<string, string> = {},
) {
  const bindRes = await fetch(`${url}/bind`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
    body: JSON.stringify({ connectionId: `conn-${Math.abs(hashCode(artifact))}`, artifacts: artifact }),
  });
  assert(bindRes.status === 200, `bind failed for ${artifact} (HTTP ${bindRes.status})`);
  const token = hub.lastToken();

  const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: "verify-hub", version: "1.0.0" });
  await client.connect(transport);
  try {
    const res = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: { type: string; text: string }[];
    };
    return { isError: !!res.isError, text: res.content?.[0]?.text ?? "" };
  } finally {
    await client.close();
  }
}

async function listTools(url: string, hub: ReturnType<typeof capturingHub>): Promise<string[]> {
  const bindRes = await fetch(`${url}/bind`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-admin-key": ADMIN_KEY },
    body: JSON.stringify({ connectionId: "conn-list", artifacts: "persona:priya.nair" }),
  });
  assert(bindRes.status === 200, `bind failed (HTTP ${bindRes.status})`);
  const token = hub.lastToken();
  const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: "verify-hub", version: "1.0.0" });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    return tools.map((t) => t.name);
  } finally {
    await client.close();
  }
}

/** Mint a real, signed-in `meridian_device` cookie the way a browser would, so we can prove
 *  the production pass-through path (`session:<cookie>`). Test-only — the server itself never
 *  handles a raw credential like this; it only ever receives the opaque forwarded artifact. */
async function mintSignedInDevice(persona: string): Promise<string> {
  const base = config.baseUrl.replace(/\/$/, "");
  const g = await fetch(`${base}/login`, { redirect: "manual" });
  const setCookie = (g.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
  const device = setCookie.map((c) => c.split(";")[0]).find((p) => p.startsWith("meridian_device="))?.split("=")[1];
  assert(!!device, "could not mint a meridian_device cookie from /login");
  const p = await fetch(`${base}/login`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: `meridian_device=${device}` },
    body: new URLSearchParams({ userId: persona }).toString(),
  });
  assert(p.status === 302 && !(p.headers.get("location") ?? "").includes("/login"), `sign-in as ${persona} failed`);
  return device!;
}

function hashCode(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return h;
}

async function main(): Promise<void> {
  const hub = capturingHub();
  const server = createMcpServer<string>({
    name: "meridian-hr",
    adminKey: ADMIN_KEY,
    jwtSecrets: JWT_SECRET,
    hubClient: hub,
  });
  registerMeridianTools(server);

  const http: HttpServer = await new Promise((resolve) => {
    const s = server.listen(0, () => resolve(s));
  });
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  console.log(`Booted MCP over Streamable HTTP at ${url}/mcp`);
  console.log(`Target app: ${config.baseUrl}\n`);

  try {
    // 1. tools/list over HTTP — every configured tool is advertised
    const names = await listTools(url, hub);
    const expected = config.readTools.length + config.writeTools.length;
    console.log(`tools/list → ${names.length} tools`);
    assert(names.length === expected, `expected ${expected} tools (all configured), got ${names.length}`);
    assert(names.includes("list_pending_approvals"), "catalog should include list_pending_approvals");

    // 2. Identity is per-call: RBAC follows the bound artifact
    const hr = await bindAndCall(url, hub, "persona:priya.nair", "list_pending_approvals");
    assert(!hr.isError, `HR read errored: ${hr.text}`);
    const hrRows = JSON.parse(hr.text) as unknown[];
    console.log(`[persona:priya.nair]  list_pending_approvals → ${hrRows.length} row(s)`);
    assert(hrRows.length > 0, "HR should see a pending queue over the hub path");

    const emp = await bindAndCall(url, hub, "persona:sarah.chen", "list_pending_approvals");
    assert(!emp.isError, `employee read errored: ${emp.text}`);
    const empRows = JSON.parse(emp.text) as unknown[];
    console.log(`[persona:sarah.chen]  list_pending_approvals → ${empRows.length} row(s) (expect 0)`);
    assert(empRows.length === 0, "employee queue must be empty — RBAC rode the bound artifact");

    // 3. session:<meridian_device> pass-through — the production credential-blind path
    const device = await mintSignedInDevice("priya.nair");
    const pass = await bindAndCall(url, hub, `session:${device}`, "list_pending_approvals");
    assert(!pass.isError, `session pass-through errored: ${pass.text}`);
    const passRows = JSON.parse(pass.text) as unknown[];
    console.log(`[session:<device>]   list_pending_approvals → ${passRows.length} row(s)`);
    assert(passRows.length > 0, "forwarded signed-in device cookie should act as HR");

    // 4. Invalid artifact → isError carrying the 401 marker the hub re-auths on
    const bad = await bindAndCall(url, hub, "session:not-a-real-device", "list_pending_approvals");
    console.log(`[session:bogus]      → isError=${bad.isError}  "${bad.text.slice(0, 60)}…"`);
    assert(bad.isError, "an unusable session must be an error result");
    assert(bad.text.includes("401 unauthorized"), "auth failure must carry the 401 marker for hub AUTH classification");

    console.log("\n✅ hub-faithful transport + BYOA seam verified end-to-end");
  } finally {
    await new Promise<void>((r) => http.close(() => r()));
  }
}

main().catch((e) => {
  console.error(`\n❌ ${(e as Error).message}`);
  process.exit(1);
});
