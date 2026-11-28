/**
 * Local end-to-end check of the MCP server: the framework's real routes, a running Meridian,
 * and a fake hub (scripts/fake-hub.ts) in place of DioscHub.
 *
 *   MERIDIAN_URL=http://localhost:3020 npm run verify:local
 *
 * It proves:
 *   1. initialize declares the test users capability; tools/list serves the whole catalog with
 *      readOnlyHint on every read, readOnlyHint false on every write, destructiveHint where set.
 *   2. The hints are sound: every DESTRUCTIVE / COMPANIONS name is a tool, each companion is a
 *      read, and each companion's required args come from its write's args (or its map).
 *   3. POST /test-users (with a ticket the hub vouches for) lists the test users, no credentials.
 *   4. POST /test-bind runs `login` against Meridian; the hub receives a test handle and the
 *      identity Meridian reports. A read and a write then run as that user with the handle:
 *      the companion read answers one leave record with named fields (status, type, dates, …),
 *      approve_leave takes, and the record's status turns 'Approved'. An unknown id is an error.
 *   5. A read-only test user can read, and is refused a write before it runs.
 *   6. A real-user bind (POST /bind, the host app's call) works the same way, and a session
 *      Meridian does not know answers HTTP 401 (the hub's re-bind signal).
 *
 * What it cannot prove: anything the real hub does with the handle (the admin's test-user
 * picker, the approval gate, the companion call before a write). That needs a running hub.
 */
import type { AddressInfo } from "node:net";
import { startFakeHub } from "./fake-hub.js";
import { createMeridianMcp } from "../src/meridian-mcp.js";
import { config } from "../src/config.js";
import { COMPANIONS, DESTRUCTIVE } from "../src/hints.js";
import { signIn } from "../src/login.js";

const MERIDIAN_URL = process.env.MERIDIAN_URL ?? "http://localhost:3020";
const HUB_KEY = "fake-hub-key";
const ADMIN_KEY = "verify-admin-key";

const TEST_USERS = [
  {
    key: "priya.nair",
    name: "Priya Nair (HR, test)",
    note: "HR executive: approves leave, runs every HR tool",
    credentials: { email: "priya.nair@meridian.co", password: "demo1234" },
  },
  {
    key: "sarah.chen",
    name: "Sarah Chen (employee, test)",
    readOnly: true,
    credentials: { email: "sarah.chen@meridian.co", password: "demo1234" },
  },
];

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

let rpcId = 0;
async function rpc(mcpUrl: string, method: string, params: unknown, token?: string) {
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}

async function call(mcpUrl: string, token: string, name: string, args: Record<string, string> = {}) {
  const r = await rpc(mcpUrl, "tools/call", { name, arguments: args }, token);
  if (r.status !== 200) return { status: r.status, isError: true, text: JSON.stringify(r.json) };
  const result = r.json.result ?? {};
  return {
    status: r.status,
    isError: !!result.isError,
    text: result.content?.[0]?.text ?? "",
    structured: result.structuredContent,
  };
}

async function post(url: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

async function main(): Promise<void> {
  const hub = await startFakeHub(0, HUB_KEY);
  const mcp = createMeridianMcp({
    meridianUrl: MERIDIAN_URL,
    adminKey: ADMIN_KEY,
    jwtSecrets: "verify-jwt-secret",
    hub: { url: hub.url, apiKey: HUB_KEY },
    testUsers: JSON.stringify(TEST_USERS),
    onTestUserEvent: (e) => console.log(`   event ${e.type} ${e.userKey}${e.tool ? " " + e.tool : ""}${e.reason ? " " + e.reason : ""}`),
  });
  const http = mcp.listen(0);
  await new Promise((r) => http.once("listening", r));
  const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const mcpUrl = `${base}/mcp`;
  console.log(`MCP ${mcpUrl} · fake hub ${hub.url} · Meridian ${MERIDIAN_URL}\n`);

  try {
    // 1. initialize + tools/list
    const init = await rpc(mcpUrl, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "verify-local", version: "1" },
    });
    const experimental = init.json?.result?.capabilities?.experimental ?? {};
    assert(experimental["dioschub/testUsers"], "initialize should declare dioschub/testUsers");
    console.log(`initialize → experimental ${JSON.stringify(Object.keys(experimental))}`);

    const list = await rpc(mcpUrl, "tools/list", {});
    const tools = list.json.result.tools as { name: string; annotations?: Record<string, boolean> }[];
    const byName = new Map(tools.map((t) => [t.name, t]));
    const reads = config.readTools.map((t) => t.name);
    const writes = config.writeTools.map((t) => t.name);
    console.log(`tools/list → ${tools.length} tools (${reads.length} reads, ${writes.length} writes)`);
    assert(tools.length === reads.length + writes.length, "tools/list should serve the whole catalog");
    for (const n of reads) assert(byName.get(n)?.annotations?.readOnlyHint === true, `${n}: readOnlyHint should be true`);
    for (const n of writes) {
      const a = byName.get(n)?.annotations ?? {};
      assert(a.readOnlyHint === false, `${n}: readOnlyHint should be false`);
      assert(!!a.destructiveHint === DESTRUCTIVE.has(n), `${n}: destructiveHint should be ${DESTRUCTIVE.has(n)}`);
    }

    // 2. hints are sound
    for (const n of DESTRUCTIVE) assert(writes.includes(n), `DESTRUCTIVE names an unknown write: ${n}`);
    for (const [w, c] of Object.entries(COMPANIONS)) {
      const wt = config.writeTools.find((t) => t.name === w);
      const rt = config.readTools.find((t) => t.name === c.via);
      assert(wt, `COMPANIONS names an unknown write: ${w}`);
      assert(rt, `${w}: companion ${c.via} is not a read tool`);
      const given = c.map ? Object.entries(c.map).filter(([from]) => from in wt.args).map(([, to]) => to) : Object.keys(wt.args);
      for (const [k, spec] of Object.entries(rt.args ?? {})) {
        if (spec.required) assert(given.includes(k), `${w} → ${c.via}: companion arg '${k}' is not supplied`);
      }
    }
    console.log(`hints → ${DESTRUCTIVE.size} destructive writes, ${Object.keys(COMPANIONS).length} write → companion pairs, all sound`);

    // 3. test user listing
    const noTicket = await post(`${base}/test-users`, { ticket: "bad-ticket" });
    assert(noTicket.status === 401, `a ticket the hub rejects should get 401, got ${noTicket.status}`);
    const listed = await post(`${base}/test-users`, { ticket: "ok-list" });
    assert(listed.status === 200, `test-users should answer 200, got ${listed.status}: ${listed.text}`);
    console.log(`\nPOST /test-users → ${listed.text}`);
    assert(!/credentials|password|@meridian\.co/.test(listed.text), "the listing must carry no credentials");
    assert(listed.text.includes("priya.nair") && listed.text.includes("sarah.chen"), "both test users should be listed");

    // 4. test-bind HR, then read + write as that user
    const bound = await post(`${base}/test-bind`, { ticket: "ok-bind-hr", userKey: "priya.nair" });
    assert(bound.status === 200, `test-bind should answer 200, got ${bound.status}: ${bound.text}`);
    const hrBind = hub.captured.testBinds.at(-1)!;
    assert(!bound.text.includes(hrBind.token), "the test-bind answer must not carry the handle");
    console.log(`POST /test-bind priya.nair → ${bound.text}; hub got identity ${JSON.stringify(hrBind.identity)}`);
    assert(hrBind.userKey === "priya.nair" && hrBind.token, "the hub should receive the test handle");
    assert(
      JSON.stringify(hrBind.identity) === JSON.stringify({ userId: "priya.nair", username: "Priya Nair", role: { id: "hr", name: "hr" } }),
      "identity should be what Meridian reports for Priya",
    );

    const queue = await call(mcpUrl, hrBind.token, "list_pending_approvals");
    assert(!queue.isError, `read as test user failed: ${queue.text}`);
    const rows = JSON.parse(queue.text) as { id: string; summary: string }[];
    console.log(`[test user priya.nair] list_pending_approvals → ${rows.map((r) => r.id).join(", ")}`);
    assert(rows.length > 0, "HR should see pending leave");
    const id = rows[0].id;

    // The companion read answers one record (the hub's approval gate diffs it), with named fields.
    const before = await call(mcpUrl, hrBind.token, "get_leave_request", { id });
    assert(!before.isError, `companion read failed: ${before.text}`);
    const rec = JSON.parse(before.text) as Record<string, string>;
    console.log(`[test user priya.nair] get_leave_request(${id}) → ${JSON.stringify({ ...rec, summary: rec.summary?.slice(0, 40) + "…" })}`);
    assert(!Array.isArray(rec) && typeof rec === "object", "a companion read must answer one object, not a list");
    assert(rec.id === id, `record id should be ${id}, got ${rec.id}`);
    for (const k of ["status", "type", "startDate", "endDate", "days", "requester", "approver", "coverage", "summary"]) {
      assert(typeof rec[k] === "string" && rec[k].length > 0, `get_leave_request: field '${k}' should be set`);
    }
    assert(/^(Pending|Escalated)$/.test(rec.status), `status should be pending or escalated before, got '${rec.status}'`);
    assert(before.structured?.status === rec.status, "the record should also be the structuredContent");

    const write = await call(mcpUrl, hrBind.token, "approve_leave", { id });
    assert(!write.isError, `write as test user failed: ${write.text}`);
    console.log(`[test user priya.nair] approve_leave(${id}) → ${write.text}`);
    const after = JSON.parse((await call(mcpUrl, hrBind.token, "get_leave_request", { id })).text) as Record<string, string>;
    console.log(`[test user priya.nair] get_leave_request(${id}) → status '${rec.status}' → '${after.status}'`);
    assert(after.status === "Approved", `status should now be 'Approved', got '${after.status}'`);

    const missing = await call(mcpUrl, hrBind.token, "get_leave_request", { id: "R-0000" });
    console.log(`[test user priya.nair] get_leave_request(R-0000) → isError=${missing.isError} ${missing.text}`);
    assert(missing.isError && /not found/.test(missing.text), "an unknown record should be an error result, not an empty list");

    // Every companion read is a single-record read.
    for (const c of new Set(Object.values(COMPANIONS).map((x) => x.via))) {
      assert(config.readTools.find((t) => t.name === c)?.single, `companion ${c} should be a single-record read`);
    }

    const blank = await call(mcpUrl, hrBind.token, "get_leave_request", { id: "  " });
    assert(blank.isError, "a blank required arg should be refused");

    // 5. read-only test user
    const ro = await post(`${base}/test-bind`, { ticket: "ok-bind-emp", userKey: "sarah.chen" });
    assert(ro.status === 200, `test-bind sarah should answer 200, got ${ro.status}: ${ro.text}`);
    const empBind = hub.captured.testBinds.at(-1)!;
    assert(empBind.readOnly === true, "sarah is read only");
    const mine = await call(mcpUrl, empBind.token, "list_my_leave");
    assert(!mine.isError, `read-only user read failed: ${mine.text}`);
    console.log(`\n[test user sarah.chen, read only] list_my_leave → ${JSON.parse(mine.text).length} request(s)`);
    const refused = await call(mcpUrl, empBind.token, "submit_leave_request", {
      type: "annual",
      startDate: "2026-12-07",
      endDate: "2026-12-08",
    });
    console.log(`[test user sarah.chen, read only] submit_leave_request → ${refused.text}`);
    assert(refused.isError && refused.text.includes("test_read_only"), "a read-only test user must be refused a write");

    // 6. real-user bind (what Meridian's bind endpoint does) + a session Meridian does not know
    const { device, identity } = await signIn(MERIDIAN_URL, { userId: "david.okonkwo" });
    const badKey = await post(`${base}/bind`, { connectionId: "ws-1", artifacts: { device }, identity }, { "x-admin-key": "nope" });
    assert(badKey.status === 403, `a wrong admin key should get 403, got ${badKey.status}`);
    const real = await post(`${base}/bind`, { connectionId: "ws-1", artifacts: { device }, identity }, { "x-admin-key": ADMIN_KEY });
    assert(real.status === 200, `bind should answer 200, got ${real.status}: ${real.text}`);
    const realToken = hub.captured.binds.at(-1)!.token;
    const mgr = await call(mcpUrl, realToken, "list_job_changes");
    assert(!mgr.isError, `read as bound user failed: ${mgr.text}`);
    console.log(`\n[bound user david.okonkwo] list_job_changes → ${mgr.text.slice(0, 80)}`);

    await post(`${base}/bind`, { connectionId: "ws-2", artifacts: { device: "not-a-device" }, identity }, { "x-admin-key": ADMIN_KEY });
    const stale = await call(mcpUrl, hub.captured.binds.at(-1)!.token, "list_job_changes");
    console.log(`[bound unknown session] list_job_changes → HTTP ${stale.status} ${stale.text}`);
    assert(stale.status === 401 && stale.text.includes("reauth_required"), "a session Meridian rejects should answer 401 reauth_required");

    const none = await rpc(mcpUrl, "tools/call", { name: "list_job_changes", arguments: {} });
    assert(none.status === 401, "a call with no handle should answer 401");

    console.log("\n✅ MCP server verified locally (framework routes, Meridian, fake hub)");
  } finally {
    await new Promise<void>((r) => http.close(() => r()));
    await new Promise<void>((r) => hub.server.close(() => r()));
  }
}

main().catch((e) => {
  console.error(`\n❌ ${(e as Error).message}`);
  process.exit(1);
});
