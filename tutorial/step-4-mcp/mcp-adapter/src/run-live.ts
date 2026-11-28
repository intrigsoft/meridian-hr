#!/usr/bin/env node
/**
 * Run the Meridian MCP server against a real DioscHub.
 *
 *   HUB_API_KEY=diosc_ak_... npm run live        (or, after a build: npm start)
 *
 * Env:
 *   HUB_URL           default http://localhost:3333
 *   HUB_API_KEY       required: a hub admin API key (diosc_ak_...) scoped `auth:bind`
 *   MCP_PORT          default 5175 (PORT also works, for platforms that inject it)
 *   MERIDIAN_URL      default http://localhost:3020 (MERIDIAN_BASE_URL also works)
 *   MCP_ADMIN_KEY     the key Meridian's bind endpoint sends to POST /bind (x-admin-key)
 *   MCP_JWT_SECRET    signs the handle JWTs; comma-separated to rotate (first signs)
 *   DIOSC_TEST_USERS  optional: test users the hub's admin can sign in as (see README)
 *
 * MCP_ADMIN_KEY and MCP_JWT_SECRET fall back to dev values with a warning, so a local run
 * needs only HUB_API_KEY. Set both for anything shared.
 */
import type { AddressInfo } from "node:net";
import { createMeridianMcp, SERVER_NAME } from "./meridian-mcp.js";

const HUB_URL = process.env.HUB_URL ?? "http://localhost:3333";
// The hub's break-glass admin token cannot bind: it is recovery only and has no `auth:bind`.
const HUB_API_KEY = process.env.HUB_API_KEY;
if (!HUB_API_KEY) {
  process.stderr.write("HUB_API_KEY is required: a hub admin API key (diosc_ak_...) scoped auth:bind\n");
  process.exit(1);
}
const MCP_PORT = Number(process.env.MCP_PORT ?? process.env.PORT ?? 5175);
const MERIDIAN_URL = process.env.MERIDIAN_URL ?? process.env.MERIDIAN_BASE_URL ?? "http://localhost:3020";

function orDev(name: string, dev: string): string {
  const v = process.env[name];
  if (v) return v;
  process.stderr.write(`[meridian-mcp] ${name} is not set: using a dev value. Set it for anything shared.\n`);
  return dev;
}
const ADMIN_KEY = orDev("MCP_ADMIN_KEY", "meridian-dev-admin-key");
const JWT_SECRETS = orDev("MCP_JWT_SECRET", "meridian-dev-jwt-secret")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const mcp = createMeridianMcp({
  meridianUrl: MERIDIAN_URL,
  adminKey: ADMIN_KEY,
  jwtSecrets: JWT_SECRETS,
  hub: { url: HUB_URL, apiKey: HUB_API_KEY },
});

const server = mcp.listen(MCP_PORT, () => {
  const url = `http://localhost:${(server.address() as AddressInfo).port}`;
  process.stderr.write(
    [
      "",
      "=== Meridian MCP ready ===",
      `Hub      : ${HUB_URL}`,
      `Meridian : ${MERIDIAN_URL}`,
      `MCP      : ${url}/mcp   <-- register this URL in the hub as "${SERVER_NAME}", http, no static auth`,
      `Bind     : ${url}/bind  <-- Meridian's bind endpoint posts here with x-admin-key`,
      "",
    ].join("\n"),
  );
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => server.close(() => process.exit(0)));
}
