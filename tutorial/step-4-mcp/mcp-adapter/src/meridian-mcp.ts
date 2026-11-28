/**
 * The Meridian front-door MCP server, built on @dioschub/mcp-server.
 *
 * The framework owns the MCP transport (Streamable HTTP, stateless), the `/bind` route the host
 * app calls, the handle JWTs the hub holds, and the test-user routes. This module only says what
 * the tools are and how to act as a user:
 *
 *   - `ctx.auth` is Meridian's own session artifact (`{ device }`, the signed-in device cookie).
 *     The adapter holds no credentials of its own: every call replays the user's session, so
 *     Meridian's RBAC gates every action (BYOA).
 *   - The tool catalog is data (config.ts); one generic engine (engine.ts) runs it.
 *   - Test users sign in exactly as Meridian's login form does (login.ts).
 */
import {
  createMcpServer,
  ReauthRequired,
  type DioscMcpServer,
  type HubBinder,
  type HubConfig,
  type Logger,
  type TestUserEvent,
  type ToolContext,
} from "@dioschub/mcp-server";
import { z } from "zod";
import { config as catalog, type AdapterConfig, type ReadTool, type WriteArg, type WriteTool } from "./config.js";
import { AuthError, FrontDoor, ToolError, type MeridianAuth } from "./engine.js";
import { DESTRUCTIVE } from "./hints.js";
import { signIn, type MeridianCredentials } from "./login.js";

export const SERVER_NAME = "meridian-mcp";

export interface MeridianMcpConfig {
  /** Meridian's base URL, e.g. http://localhost:3020. */
  meridianUrl: string;
  /** Authenticates the host app's `POST /bind` (header `x-admin-key` or a bearer). */
  adminKey: string;
  /** Signs the handle JWTs the hub holds. Pass an array to rotate (first signs, all verify). */
  jwtSecrets: string | string[];
  /** The hub (real use), or a custom binder (tests). One is required. */
  hub?: HubConfig;
  hubClient?: HubBinder;
  /** The test users list as JSON. Default: the DIOSC_TEST_USERS variable. */
  testUsers?: string;
  /** Audit hook for test-user events. Default: one line on stderr. */
  onTestUserEvent?: (event: TestUserEvent) => void;
  logger?: Logger;
}

/** One catalog arg → zod. Every arg is a string on the wire, as the catalog always declared. */
function argSchema(spec: { required: boolean; description: string }): z.ZodType<string | undefined> {
  const s = z.string().describe(spec.description);
  return spec.required ? s.regex(/\S/, "must not be blank") : s.optional();
}

function inputOf(args: Record<string, { required: boolean; description: string }> | undefined) {
  const shape: Record<string, z.ZodType<string | undefined>> = {};
  for (const [k, spec] of Object.entries(args ?? {})) shape[k] = argSchema(spec);
  return z.object(shape);
}

/** Drop absent optionals: the engine treats a missing arg and an empty form field differently. */
function present(args: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(args)) if (typeof v === "string") out[k] = v;
  return out;
}

export function createMeridianMcp(cfg: MeridianMcpConfig): DioscMcpServer<MeridianAuth> {
  const adapter: AdapterConfig = { ...catalog, baseUrl: cfg.meridianUrl };

  const server = createMcpServer<MeridianAuth>({
    name: SERVER_NAME,
    version: "0.3.0",
    adminKey: cfg.adminKey,
    jwtSecrets: cfg.jwtSecrets,
    ...(cfg.hub ? { hub: cfg.hub } : {}),
    ...(cfg.hubClient ? { hubClient: cfg.hubClient } : {}),
    ...(cfg.logger ? { logger: cfg.logger } : {}),
    // Test users: the hub's admin can sign in as one of these to try the tools as that user.
    // Off unless the list has entries. Credentials are what Meridian's login form takes.
    testUsers: {
      users: cfg.testUsers,
      async login(credentials, _entry, ctx) {
        const { device, identity } = await signIn(adapter.baseUrl, credentials as MeridianCredentials, ctx.signal);
        ctx.logger.debug("meridian sign-in ok", { userId: identity.userId, role: identity.role.id });
        return { auth: { device }, identity };
      },
      onEvent: cfg.onTestUserEvent ?? ((event) => process.stderr.write(`[test users] ${JSON.stringify(event)}\n`)),
    },
  });

  /** Run one tool as the bound user. A bounce to /login is a re-bind; other failures are tool errors. */
  async function asUser(ctx: ToolContext<MeridianAuth>, run: (door: FrontDoor) => Promise<unknown>) {
    try {
      const door = new FrontDoor(adapter, ctx.signal);
      door.authenticate(ctx.auth);
      return await run(door);
    } catch (e) {
      if (e instanceof AuthError) throw new ReauthRequired(e.message);
      if (e instanceof ToolError) {
        return { isError: true, content: [{ type: "text" as const, text: `ERROR: ${e.message}` }] };
      }
      throw e;
    }
  }

  for (const t of adapter.readTools as ReadTool[]) {
    server.tool({
      name: t.name,
      description: t.description,
      input: inputOf(t.args),
      annotations: { readOnlyHint: true },
      handler: (args, ctx) =>
        asUser(ctx, (door) => (t.single ? door.readRecord(t, present(args)) : door.read(t, present(args)))),
    });
  }

  for (const t of adapter.writeTools as WriteTool[]) {
    server.tool({
      name: t.name,
      description: t.description,
      input: inputOf(t.args as Record<string, WriteArg>),
      annotations: { readOnlyHint: false, ...(DESTRUCTIVE.has(t.name) ? { destructiveHint: true } : {}) },
      handler: (args, ctx) => asUser(ctx, (door) => door.write(t, present(args))),
    });
  }

  server.app.get("/health", (_req, res) => {
    res.json({ status: "healthy", service: SERVER_NAME });
  });

  return server;
}
