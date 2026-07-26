/**
 * BYOA artifact grammar — the credential-blind seam between DioscHub and Meridian.
 *
 * The adapter is a BLIND COURIER: it holds the artifact the app bound, replays it
 * to Meridian, and never reads or forges it. The framework hands it as `ctx.auth`.
 *
 * Two artifact shapes:
 *   - `grant:<jwt>`   — PRODUCTION. A scoped, short-lived, audience-bound delegation
 *     token Meridian minted and signs (see the app's AssistantGrant). The adapter
 *     presents it on the `X-Meridian-Grant` header; Meridian verifies + scopes it.
 *     The adapter cannot read or forge it — no signing secret ever reaches here.
 *   - `persona:<userId>` — DEV/TEST ONLY. Passwordless login as an arbitrary user.
 *     This is an impersonation primitive, so it is FAIL-CLOSED: disabled unless
 *     MERIDIAN_ALLOW_PERSONA=true (never set in a deployed adapter). A bare value
 *     (no scheme) is treated as a persona for convenience in local drives.
 *
 * The old `session:<device>` shape (forwarding the raw device cookie) is GONE — it
 * handed the assistant an unscoped, long-lived copy of the user's browser session.
 *
 * The artifact is a credential. It is never logged, never returned in a tool result.
 */

export type Artifact =
  | { mode: "grant"; value: string }
  | { mode: "persona"; value: string };

/** Parse the artifact grammar. `grant:` → grant; `persona:`/bare → persona. */
export function parseArtifact(raw: string): Artifact {
  const i = raw.indexOf(":");
  const scheme = i > 0 ? raw.slice(0, i) : "";
  const value = i > 0 ? raw.slice(i + 1) : raw;
  if (scheme === "grant") return { mode: "grant", value: value.trim() };
  if (scheme === "persona") return { mode: "persona", value: value.trim() };
  // Bare value → persona (dev convenience). Anything else (e.g. a legacy
  // `session:` artifact) also lands here and will fail the persona login cleanly.
  return { mode: "persona", value: raw.trim() };
}
