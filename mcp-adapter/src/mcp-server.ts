/**
 * The Meridian front-door MCP tools, registered on `@intrigsoft/dioschub-mcp-server`.
 *
 * Every tool call is STATELESS and per-identity: the framework hands the resolved
 * BYOA artifact as `ctx.auth`; we parse it, open a fresh session as that identity,
 * run the one tool, and return. No shared session, no persona singleton — so two
 * users hitting the same server never cross wires, and the app's own RBAC gates
 * every call (RBAC-for-free).
 *
 * Tools are CONFIG-DRIVEN (config.readTools / config.writeTools): each declares
 * its args as `{ required, description }`, which we compile into a zod object for
 * the framework to validate and advertise. Failures are returned as isError
 * results whose message carries the `401 unauthorized` / `403 forbidden` marker
 * DioscHub's `classifyMcpError` routes on — never thrown, so the hub sees the
 * marker, not a transport crash.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { DioscMcpServer } from "@intrigsoft/dioschub-mcp-server";
import { z } from "zod";
import { FrontDoor, ToolError } from "./engine.js";
import { parseArtifact } from "./auth.js";
import { config, type ReadTool, type WriteTool } from "./config.js";

type ArgSpec = Record<string, { required: boolean; description: string }>;

/** Compile a config arg-spec into a zod object (all string fields). Undefined for no-arg tools. */
function argsToZod(args?: ArgSpec): z.ZodObject<z.ZodRawShape> | undefined {
  const entries = Object.entries(args ?? {});
  if (entries.length === 0) return undefined;
  const shape = Object.fromEntries(
    entries.map(([k, spec]) => {
      const base = z.string().describe(spec.description);
      return [k, spec.required ? base : base.optional()];
    }),
  );
  return z.object(shape);
}

/** Required args must be present AND non-blank (zod allows ""); mirror the old contract. */
function requireArgs(name: string, args: ArgSpec | undefined, provided: Record<string, unknown>): void {
  for (const [k, spec] of Object.entries(args ?? {})) {
    if (spec.required && (provided[k] == null || String(provided[k]).trim() === "")) {
      throw new ToolError(`${name}: missing required argument '${k}'`);
    }
  }
}

const text = (obj: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(obj, null, 2) }] });

/** Wrap a tool body so a ToolError (incl. Auth/Forbidden markers) becomes an isError result. */
async function guard(run: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await run();
  } catch (e) {
    // The message carries the 401/403 marker (AuthError/ForbiddenError) the hub classifies on.
    return { content: [{ type: "text", text: `ERROR: ${(e as Error).message}` }], isError: true };
  }
}

/** Register the Meridian tool surface (reads + writes) onto a framework MCP server. */
export function registerMeridianTools(server: DioscMcpServer<string>): void {
  for (const rt of config.readTools) {
    server.tool({
      name: rt.name,
      description: rt.description,
      input: argsToZod(rt.args),
      handler: (args, ctx) =>
        guard(async () => {
          const provided = (args ?? {}) as Record<string, string>;
          requireArgs(rt.name, rt.args, provided);
          const door = new FrontDoor(config);
          await door.authenticate(parseArtifact(ctx.auth));
          return text(await door.read(rt as ReadTool, provided));
        }),
    });
  }

  for (const wt of config.writeTools) {
    server.tool({
      name: wt.name,
      description: wt.description,
      input: argsToZod(wt.args),
      handler: (args, ctx) =>
        guard(async () => {
          const provided = (args ?? {}) as Record<string, string>;
          requireArgs(wt.name, wt.args, provided);
          const door = new FrontDoor(config);
          await door.authenticate(parseArtifact(ctx.auth));
          return text(await door.write(wt as WriteTool, provided));
        }),
    });
  }
}
