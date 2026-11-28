/**
 * A stand-in for the three DioscHub routes the MCP server calls, for local checks only:
 *
 *   POST /api/auth/test-tickets/verify  a ticket is valid when it starts with "ok-"
 *   POST /api/auth/test-bind            records the test handle it is given
 *   POST /api/auth/bind                 records the real-user handle it is given
 *   GET  /_captured                     what it recorded (handles included: local use only)
 *
 * It checks the `x-api-key` header against FAKE_HUB_API_KEY (default "fake-hub-key"). It does
 * not do what the real hub does with a handle (no chat, no approval gate, no companion call).
 *
 *   npm run fake-hub              (FAKE_HUB_PORT, default 3999)
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface Captured {
  testBinds: { userKey: string; readOnly: boolean; identity: unknown; token: string; instanceName?: string }[];
  binds: { wsId: string; identity: unknown; token: string }[];
  verifies: { ticket: string; purpose: string; userKey?: string; instanceName?: string }[];
}

async function body(req: IncomingMessage): Promise<Record<string, any>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    return {};
  }
}

const bearer = (a: unknown) => (typeof a === "string" ? a.replace(/^Bearer\s+/i, "") : "");

export function startFakeHub(port = 0, apiKey = "fake-hub-key"): Promise<{ url: string; captured: Captured; server: Server }> {
  const captured: Captured = { testBinds: [], binds: [], verifies: [] };
  const server = createServer(async (req, res) => {
    const send = (status: number, payload: unknown) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));
    if (req.method === "GET" && req.url === "/_captured") return send(200, captured);
    if (req.method !== "POST") return send(404, { error: "not_found" });
    if (req.headers["x-api-key"] !== apiKey) return send(401, { error: "unauthorized", code: "api_key" });
    const b = await body(req);
    switch (req.url) {
      case "/api/auth/test-tickets/verify":
        captured.verifies.push({ ticket: b.ticket, purpose: b.purpose, userKey: b.userKey, instanceName: b.instanceName });
        return send(200, { valid: typeof b.ticket === "string" && b.ticket.startsWith("ok-") });
      case "/api/auth/test-bind":
        if (typeof b.ticket !== "string" || !b.ticket.startsWith("ok-")) return send(401, { code: "invalid_ticket" });
        captured.testBinds.push({
          userKey: b.userKey,
          readOnly: b.readOnly,
          identity: b.identity,
          token: bearer(b.authArtifacts?.headers?.Authorization),
          instanceName: b.instanceName,
        });
        return send(200, { ok: true });
      case "/api/auth/bind":
        captured.binds.push({ wsId: b.wsId, identity: b.identity, token: bearer(b.authArtifacts?.headers?.Authorization) });
        return send(200, { ok: true });
      default:
        return send(404, { error: "not_found" });
    }
  });
  return new Promise((resolve) =>
    server.listen(port, "127.0.0.1", () =>
      resolve({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, captured, server }),
    ),
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.FAKE_HUB_PORT ?? 3999);
  const { url } = await startFakeHub(port, process.env.FAKE_HUB_API_KEY ?? "fake-hub-key");
  process.stderr.write(`fake hub on ${url} (x-api-key: ${process.env.FAKE_HUB_API_KEY ?? "fake-hub-key"})\n`);
}
