/**
 * Tool metadata beyond the catalog: which writes are destructive (MCP `destructiveHint`).
 *
 * Every read tool is listed with `readOnlyHint: true` and every write with `readOnlyHint: false`
 * (see meridian-mcp.ts).
 */

/** Writes that delete something or end someone's employment. */
export const DESTRUCTIVE: ReadonlySet<string> = new Set([
  "delete_requisition",
  "delete_onboarding_template",
  "delete_cycle",
  "remove_cycle_competency",
  "remove_blackout",
  "remove_holiday",
  "remove_competency",
  "remove_department",
  "remove_level",
  "remove_comp_band",
  "complete_offboarding",
]);
