/**
 * Tool metadata beyond the catalog: which writes are destructive (MCP `destructiveHint`), and
 * which read tool shows the entity a write changes (the hub approval gate's "companion").
 *
 * Every read tool is listed with `readOnlyHint: true` and every write with `readOnlyHint: false`
 * (see meridian-mcp.ts). `scripts/verify-local.ts` checks every name here exists and that each
 * companion's required args are covered by its write's args.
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

/**
 * Write → the read tool that fetches the entity it updates or deletes, by the same id.
 *
 * In the hub, set the write's companion tool to `via` and its record id parameter to the write's
 * id arg. The hub passes the write's args to the companion; a read tool ignores args it does not
 * declare. `map` is the hub's parameter mapping (write arg → companion arg) where the names differ.
 *
 * Not listed: creates (no entity yet), and self-service writes with no record id (the hub only
 * calls a companion when the write has a record id parameter or a mapping): submit_leave_request,
 * submit_legal_name_change, submit_bank_change, set_work_week_target, set_leave_allowances,
 * set_leave_rules, and the add_* / create_* / start_* tools.
 */
export const COMPANIONS: Readonly<Record<string, { via: string; map?: Record<string, string> }>> = {
  // leave
  approve_leave: { via: "get_leave_request" },
  reject_leave: { via: "get_leave_request" },
  request_leave_info: { via: "get_leave_request" },
  undo_leave_decision: { via: "get_leave_request" },
  withdraw_leave_request: { via: "get_leave_request" },
  // time
  approve_timesheet: { via: "get_timesheet_approval" },
  save_timesheet: { via: "get_my_timesheet" },
  submit_timesheet: { via: "get_my_timesheet" },
  // job changes
  approve_job_change: { via: "get_job_change" },
  reject_job_change: { via: "get_job_change" },
  cancel_job_change: { via: "get_job_change" },
  // directory
  edit_employee: { via: "get_employee" },
  set_employee_status: { via: "get_employee" },
  // profile changes (HR side)
  approve_profile_change: { via: "get_profile_change" },
  reject_profile_change: { via: "get_profile_change" },
  // onboarding cases
  complete_onboarding_step: { via: "get_onboarding_case" },
  upload_onboarding_doc: { via: "get_onboarding_case" },
  reopen_onboarding_step: { via: "get_onboarding_case" },
  convert_onboarding_to_employee: { via: "get_onboarding_case" },
  // onboarding templates
  update_onboarding_template: { via: "get_onboarding_template" },
  delete_onboarding_template: { via: "get_onboarding_template" },
  add_template_step: { via: "get_onboarding_template" },
  edit_template_step: { via: "get_onboarding_template" },
  // offboarding
  toggle_offboarding_task: { via: "get_offboarding_case" },
  complete_offboarding: { via: "get_offboarding_case" },
  cancel_offboarding: { via: "get_offboarding_case" },
  // performance: cycles
  launch_cycle: { via: "get_cycle", map: { id: "cycle" } },
  close_cycle: { via: "get_cycle", map: { id: "cycle" } },
  delete_cycle: { via: "get_cycle", map: { id: "cycle" } },
  rename_cycle: { via: "get_cycle" },
  set_cycle_timeline: { via: "get_cycle" },
  set_competency_weight: { via: "get_cycle" },
  add_cycle_competency: { via: "get_cycle" },
  remove_cycle_competency: { via: "get_cycle" },
  balance_cycle_weights: { via: "get_cycle" },
  // performance: reviews
  submit_self_review: { via: "get_review" },
  submit_manager_review: { via: "get_review" },
  commit_calibration: { via: "get_review" },
  reopen_calibration: { via: "get_review" },
  // recruitment: requisitions
  update_requisition_details: { via: "get_requisition" },
  toggle_panel_member: { via: "get_requisition" },
  submit_requisition: { via: "get_requisition" },
  approve_requisition: { via: "get_requisition" },
  reject_requisition: { via: "get_requisition" },
  delete_requisition: { via: "get_requisition" },
  close_requisition: { via: "get_requisition" },
  // recruitment: candidates and offers
  submit_scorecard: { via: "get_candidate" },
  add_candidate_note: { via: "get_candidate" },
  advance_candidate: { via: "get_candidate" },
  reject_candidate: { via: "get_candidate" },
  reopen_candidate: { via: "get_candidate" },
  make_offer: { via: "get_candidate" },
  approve_offer: { via: "get_candidate" },
  extend_offer: { via: "get_candidate" },
  accept_offer: { via: "get_candidate" },
  decline_offer: { via: "get_candidate" },
  // admin: these items have no page of their own; the companion is the page that lists them
  remove_blackout: { via: "get_admin_settings" },
  remove_holiday: { via: "get_admin_settings" },
  update_competency: { via: "get_admin_settings" },
  remove_competency: { via: "get_admin_settings" },
  update_comp_band: { via: "get_org_structure" },
  remove_comp_band: { via: "get_org_structure" },
  remove_department: { via: "get_org_structure" },
  remove_level: { via: "get_org_structure" },
  set_access_role: { via: "get_roles_and_access" },
};
