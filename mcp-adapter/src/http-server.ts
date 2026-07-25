#!/usr/bin/env node
/**
 * HTTP entrypoint — `npm run mcp:http` (or `npm start`). This is what DioscHub connects to.
 *
 * Built on `@intrigsoft/dioschub-mcp-server`, which owns the OAuth-style token
 * exchange (MCP spec 2025-11-25). It exposes two routes:
 *
 *   POST /bind  — the Meridian app calls this (server-to-server) with the hub
 *                 connectionId + the `session:<meridian_device>` artifact,
 *                 authenticated with the admin bind key. The framework caches the
 *                 artifact, mints an audience-bound handle-JWT referencing it, and
 *                 registers that handle with the hub. See the app's
 *                 DioscBindController for the caller.
 *   POST /mcp   — every protocol request from the hub. On tools/call the framework
 *                 validates the handle-JWT, resolves the cached artifact, and hands
 *                 it to the tool as `ctx.auth`. The device cookie never reaches the
 *                 hub; it only ever holds the opaque handle. Invalid/expired → 401.
 */
import { createMcpServer } from "@intrigsoft/dioschub-mcp-server";
import { registerMeridianTools } from "./mcp-server.js";
import { config } from "./config.js";

const PORT = Number(process.env.PORT ?? process.env.MERIDIAN_MCP_PORT ?? 5175);

// Admin bind key the Meridian app must present to /bind. Without it, anyone who
// could reach this adapter could mint bindings for arbitrary identities.
const ADMIN_KEY = process.env.MCP_BIND_SECRET ?? "";
if (!ADMIN_KEY) {
  console.error("[auth] MCP_BIND_SECRET not set — /bind will reject every caller (set it in production)");
}
// HS256 secret signing the handle-JWT (distinct from the admin key).
const JWT_SECRET = process.env.MCP_JWT_SECRET || "dev-insecure-meridian-mcp-jwt-secret";
if (!process.env.MCP_JWT_SECRET) {
  console.error("[auth] MCP_JWT_SECRET not set — using an insecure dev fallback");
}

const server = createMcpServer<string>({
  name: "meridian-hr",
  version: "0.2.0",
  // The app→adapter bind secret and the adapter→hub admin key are DISTINCT roles:
  //   adminKey    authenticates the Meridian app's call to /bind.
  //   hub.apiKey  is the hub admin key (scope auth:bind) the adapter uses to
  //               register the session with the hub.
  adminKey: ADMIN_KEY,
  jwtSecrets: JWT_SECRET,
  hub: {
    url: (process.env.DIOSC_HUB_URL ?? "http://localhost:3333").replace(/\/$/, ""),
    apiKey: process.env.DIOSC_HUB_API_KEY ?? "",
  },
});

registerMeridianTools(server);

// Health probe (Railway/uptime checks).
server.app.get("/health", (_req, res) => {
  res.json({ status: "healthy", service: "meridian-mcp" });
});

server.listen(PORT, () => {
  // stderr — never pollute a stdout protocol stream.
  console.error(`meridian-hr MCP (HTTP) listening on http://localhost:${PORT}/mcp  (base=${config.baseUrl})`);
});
