/**
 * BYOA artifact grammar — the credential-blind seam between DioscHub and Meridian.
 *
 * The adapter is built on `@intrigsoft/dioschub-mcp-server`, which owns the
 * OAuth-style token exchange: the hub presents the framework's handle-JWT on
 * every tool call, the framework resolves the cached Meridian artifact, and hands
 * it to the tool handler as `ctx.auth` (a raw string). This module only parses
 * that string into the artifact grammar the engine acts on. Meridian has no
 * machine API, so the artifact isn't a bearer token an API validates — it names
 * *which session to act as*.
 *
 * Two artifact shapes, one per real deployment mode:
 *   - `session:<meridian_device>` — PASS-THROUGH. The forwarded value is the visitor's
 *     own signed-in device cookie; the adapter acts as them with zero credentials of its
 *     own. This is the production path (RBAC + identity ride with the cookie).
 *   - `persona:<userId>`         — DEV EXCHANGE. Meridian's login is passwordless, so the
 *     adapter mints a fresh signed-in session via POST /login. Demo/local convenience.
 *
 * The artifact is a credential. It is never logged, never returned in a tool result.
 */

export type Artifact =
  | { mode: "session"; value: string }
  | { mode: "persona"; value: string };

/** Parse the artifact grammar. A bare value (no `scheme:` prefix) is treated as a persona,
 *  so `persona:sarah.chen` and a bare `sarah.chen` both still work. */
export function parseArtifact(raw: string): Artifact {
  const i = raw.indexOf(":");
  const scheme = i > 0 ? raw.slice(0, i) : "";
  const value = i > 0 ? raw.slice(i + 1) : raw;
  if (scheme === "session") return { mode: "session", value: value.trim() };
  if (scheme === "persona") return { mode: "persona", value: value.trim() };
  return { mode: "persona", value: raw.trim() };
}
