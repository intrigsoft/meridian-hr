# Meridian HR — Front-Door MCP Adapter

An MCP server that lets a DioscHub assistant operate **Meridian HR**, a server-rendered
Thymeleaf app with **no REST API** — the common shape of real legacy line-of-business
systems. It's an **Open/Closed extension**: the app stays untouched; the adapter drives
its existing HTML interface from the outside, the same way a browser does.

## How it works

```
Meridian ──POST /bind { connectionId, artifacts:{device}, identity }──►  this adapter ──handle──► Hub
Hub ──MCP over Streamable HTTP (Bearer <handle>)───────────────────────►  this adapter ──HTTP + HTML──► Meridian
                                                          (@dioschub/mcp-server)   (the front door)
```

The adapter is built on **[`@dioschub/mcp-server`](https://github.com/intrigsoft/dioschub-mcp-server-node)**.
The framework owns the MCP transport (stateless Streamable HTTP), the `/bind` route, the opaque
audience-bound handles the hub holds, and the test-user routes. This package only says what the
tools are (`src/config.ts`), how to run them (`src/engine.ts`), and how to sign in (`src/login.ts`).

**Bring your own auth.** The native artifact is Meridian's own session: `{ device }`, the
signed-in `meridian_device` cookie. Meridian's bind endpoint (tutorial step 3) posts it to
`/bind` with the adapter's admin key; the framework stores it and gives the hub only a handle.
On each tool call the hub presents the handle, and the tool gets the artifact back as
`ctx.auth`. The adapter holds **no credentials of its own**; it replays the user's session, so
the model and the hub never see the cookie. When Meridian bounces a call to `/login` (the
session is gone), the tool throws `ReauthRequired`: the call answers `401` and the hub asks
the app to re-bind. Per tool call the engine then:

1. **Reads** — GETs the page, scopes to the relevant region by a stable anchor, and
   **sanitizes it to visible text** (`summary`, fuzzy — survives a re-skin). The exact
   record **`id`** is lifted separately from an attribute (the write handle).
2. **Writes** — POSTs the same form the browser submits. The model supplies intent +
   values; the adapter owns the exact path, hidden fields, and (for real legacy apps) the
   harvested CSRF token. A post-write check confirms the change took, or fails loud.

**RBAC for free:** because it goes through the front door as a logged-in user, Meridian's
own authorization gates every action — a write handle only appears in the HTML when the
session is allowed to act. There is no side door to bypass.

## Design line

- **Reading is fuzzy** (sanitized text the model reasons over) — robust to markup drift.
- **The write handle and form body are exact** (engine-owned) — no LLM-authored POST bodies.
- **Selectors scope, they don't field-scrape** — one stable anchor per region, not `td[4]`.
- **Empty scope fails loud** — a login redirect or re-skin throws, never a hallucinated result.

## Run

`@dioschub/mcp-server` is a `file:` dependency on a local checkout of the framework
(`../../../../../dioschub-mcp-server-node-wt-test-users`: `intrigsoft/dioschub-mcp-server-node`
PR #9, built with `npm run build`). It becomes a version
once PR #9 is released; until then the Docker image does not build.

```bash
# 1. Meridian (repo root, JDK 21): http://localhost:3020
./gradlew bootRun

# 2. The adapter (Node 22): http://localhost:5175/mcp
cd tutorial/step-4-mcp/mcp-adapter
npm install
HUB_API_KEY=diosc_ak_... npm run live      # or: npm run build && npm start
```

Env (see `.env.example`): `HUB_URL` (default `http://localhost:3333`), `HUB_API_KEY` (required:
a hub admin API key scoped `auth:bind`), `MCP_PORT` (default 5175, or `PORT`), `MERIDIAN_URL`
(default `http://localhost:3020`), `MCP_ADMIN_KEY` (the key Meridian's bind endpoint sends),
`MCP_JWT_SECRET` (signs the handles), `DIOSC_TEST_USERS` (optional). The two `MCP_*` secrets
fall back to dev values with a warning. The entry prints the MCP URL to register.

Checks:

```bash
npm run verify:local   # the MCP server: framework routes + a running Meridian + a fake hub
npm run verify         # the engine, domain by domain, against MERIDIAN_URL (default staging)
```

## Register in DioscHub

Add an MCP server named **`meridian-mcp`** (the name must match: the framework scopes its
handles to it), transport **http**, URL **`http://<host>:5175/mcp`**, **no static auth** (a
"conduit": the hub forwards each session's handle only to credential-less servers). Attach it
to the assistant, then restart the hub so it scans the tools. In Meridian set
`meridian.diosc.mcp-url` to the adapter's base URL and `meridian.diosc.mcp-admin-key` to its
`MCP_ADMIN_KEY`.

## Test users

The hub's admin can try the tools **as a Meridian user** without typing a password into the
hub. List the accounts in `DIOSC_TEST_USERS` (a secret: set it in the platform, never commit
it). The admin sees each user's `key`, `name`, `note` and whether it is read only; the
`credentials` never leave this server. On a pick, `login` signs in **exactly as Meridian's login
form does** (`POST /login` with `email` + `password`, or a demo button's `userId`; Meridian has no
CSRF token) and returns `{ device }` plus the identity from the app shell
(`{ userId, username, role: { id, name } }`, role `employee` | `manager` | `hr`, the same shape
the bind endpoint sends). A read-only user runs only `readOnlyHint: true` tools.

Example, with Meridian's seeded demo accounts (the demo app does not check passwords; the
login form's preset is `demo1234`):

```json
[
  {
    "key": "priya.nair",
    "name": "Priya Nair (HR, test)",
    "note": "HR executive: approves leave, runs every HR tool",
    "credentials": { "email": "priya.nair@meridian.co", "password": "demo1234" }
  },
  {
    "key": "sarah.chen",
    "name": "Sarah Chen (employee, test)",
    "readOnly": true,
    "credentials": { "email": "sarah.chen@meridian.co", "password": "demo1234" }
  }
]
```

Other seeded users: `david.okonkwo` (manager, Engineering), `nadia.rahman` (manager, Design),
`alex.whitfield` (HR). Each sign-in gets its own device, so a test user works in a fresh copy of
the seed data (reset when Meridian restarts).

## Tools

**121 tools (36 reads · 85 writes) across 11 domains**. The catalog lives in `src/config.ts` —
adding a domain is adding data, not code. Every read is annotated `readOnlyHint: true`, every
write `readOnlyHint: false`; the writes that delete something or end an employment
(`delete_*`, `remove_*`, `complete_offboarding`) also carry `destructiveHint: true`
(`src/hints.ts`).

Three engine affordances the catalog uses beyond plain reads/writes:

- **`returns.fromLocation`** — creates that 302 to the new entity's page lift the new id out of the
  redirect `Location` and return it as `created` (leave requests, employees, onboarding cases,
  templates, cycles, requisitions).
- **`expandJson`** — one arg carries a JSON object the engine expands into the app's dynamic form
  fields (review scores `s_<compId>`, scorecard ratings `rating_<attrId>`, allowances `allow_<typeId>`).
- **`match`** — a get-by-id read over a list page keeps only the row whose handle equals the
  call's args (`get_job_change`, `get_offboarding_case`, …).

| Domain | Reads | Writes |
|--------|-------|--------|
| leave | `list_pending_approvals`, `list_my_leave`, `list_leave_balances`, `get_leave_request` | `approve_leave`, `reject_leave`, `submit_leave_request`, `withdraw_leave_request`, `request_leave_info`, `undo_leave_decision` |
| time | `list_time_approvals`, `get_my_timesheet`, `get_timesheet_approval` | `approve_timesheet`, `save_timesheet`, `submit_timesheet` |
| jobchange | `list_job_changes`, `get_job_change` | `approve_job_change`, `reject_job_change`, `request_job_change`, `cancel_job_change` |
| recruitment | `list_requisition_approvals`, `list_requisitions`, `get_requisition`, `get_pipeline`, `get_candidate` | `approve_requisition`, `create_requisition`, `update_requisition_details`, `toggle_panel_member`, `submit_requisition`, `reject_requisition`, `delete_requisition`, `close_requisition`, `add_candidate`, `submit_scorecard`, `add_candidate_note`, `advance_candidate`, `reject_candidate`, `reopen_candidate`, `make_offer`, `approve_offer`, `extend_offer`, `accept_offer`, `decline_offer` |
| directory | `search_directory`, `get_employee` | `add_employee`, `edit_employee`, `set_employee_status` |
| onboarding | `list_onboarding_cases`, `list_onboarding_steps`, `get_onboarding_case`, `list_onboarding_templates`, `get_onboarding_template` | `complete_onboarding_step`, `start_onboarding`, `upload_onboarding_doc`, `reopen_onboarding_step`, `convert_onboarding_to_employee`, `create_onboarding_template`, `update_onboarding_template`, `delete_onboarding_template`, `add_template_step`, `edit_template_step` |
| offboarding | `list_offboarding`, `list_offboarding_tasks`, `get_offboarding_case` | `toggle_offboarding_task`, `start_offboarding`, `complete_offboarding`, `cancel_offboarding` |
| profile | `list_profile_change_approvals`, `get_profile_change`, `get_my_profile` | `submit_legal_name_change`, `submit_bank_change`, `approve_profile_change`, `reject_profile_change` |
| performance | `list_cycles`, `get_cycle`, `list_reviews`, `get_review` | `create_cycle`, `launch_cycle`, `close_cycle`, `delete_cycle`, `rename_cycle`, `set_cycle_timeline`, `set_competency_weight`, `add_cycle_competency`, `remove_cycle_competency`, `balance_cycle_weights`, `submit_self_review`, `submit_manager_review`, `commit_calibration`, `reopen_calibration` |
| analytics | `get_analytics` | — |
| admin | `get_admin_settings`, `get_org_structure`, `get_roles_and_access`, `get_audit_log` | `set_work_week_target`, `set_leave_allowances`, `set_leave_rules`, `add_blackout`, `remove_blackout`, `add_holiday`, `remove_holiday`, `add_competency`, `update_competency`, `remove_competency`, `add_department`, `remove_department`, `add_level`, `remove_level`, `add_comp_band`, `update_comp_band`, `remove_comp_band`, `set_access_role` |

Deliberately not exposed: `/time/clock`, `/profile/lists`, `/settings/workweek/day`,
`/settings/change-types/toggle`, `/performance/designer/dept`, `/recruitment/req/{id}/scorecard/toggle`,
`/org/levels/move`, auth routes, and the CSV export.

## Companion reads (approval gate)

The hub's approval gate can call a read tool before a write (the write's **companion**) and show
the entity as it is now. Each write that changes or deletes an existing entity has a read that
fetches it by the same id; `src/hints.ts` (`COMPANIONS`) is the source. In the hub, set the
write's companion tool and its record id parameter; the hub passes the write's args, and a read
ignores args it does not declare.

A companion read answers **one record** (a JSON object, also the `structuredContent`), not a list,
so the hub can diff it before and after the write: the args that name it, any named fields, and
the page's `summary` text. A record it cannot find is an error result (`not found`).
`get_leave_request` has named fields: `id`, `status`, `requester`, `type`, `startDate`, `endDate`,
`days`, `coverage`, `approver`, `submitted`. `get_onboarding_template` holds its rows as `steps`.

| Companion read | Writes (record id parameter) |
|----------------|------------------------------|
| `get_leave_request` | `approve_leave`, `reject_leave`, `request_leave_info`, `undo_leave_decision`, `withdraw_leave_request` (`id`) |
| `get_timesheet_approval` | `approve_timesheet` (`empId` + `week`) |
| `get_my_timesheet` | `save_timesheet`, `submit_timesheet` (`week`) |
| `get_job_change` | `approve_job_change`, `reject_job_change`, `cancel_job_change` (`id`) |
| `get_employee` | `edit_employee`, `set_employee_status` (`id`) |
| `get_profile_change` | `approve_profile_change`, `reject_profile_change` (`empId` + `cid`) |
| `get_onboarding_case` | `complete_onboarding_step`, `upload_onboarding_doc`, `reopen_onboarding_step`, `convert_onboarding_to_employee` (`caseId`) |
| `get_onboarding_template` | `update_onboarding_template`, `delete_onboarding_template`, `add_template_step`, `edit_template_step` (`tplId`) |
| `get_offboarding_case` | `toggle_offboarding_task`, `complete_offboarding`, `cancel_offboarding` (`caseId`) |
| `get_cycle` | `rename_cycle`, `set_cycle_timeline`, `set_competency_weight`, `add_cycle_competency`, `remove_cycle_competency`, `balance_cycle_weights` (`cycle`); `launch_cycle`, `close_cycle`, `delete_cycle` (`id`, mapping `{"id":"cycle"}`) |
| `get_review` | `submit_self_review`, `submit_manager_review`, `commit_calibration`, `reopen_calibration` (`cycle` + `emp`) |
| `get_requisition` | `update_requisition_details`, `toggle_panel_member`, `submit_requisition`, `approve_requisition`, `reject_requisition`, `delete_requisition`, `close_requisition` (`id`) |
| `get_candidate` | `submit_scorecard`, `add_candidate_note`, `advance_candidate`, `reject_candidate`, `reopen_candidate`, `make_offer`, `approve_offer`, `extend_offer`, `accept_offer`, `decline_offer` (`id`) |
| `get_admin_settings` | `remove_blackout`, `remove_holiday`, `update_competency`, `remove_competency` (`id`) |
| `get_org_structure` | `update_comp_band`, `remove_comp_band` (`id`); `remove_department`, `remove_level` (`name`) |
| `get_roles_and_access` | `set_access_role` (`empId`) |

The admin items (blackouts, holidays, competencies, bands, departments, levels, access roles)
have no page of their own, so their companion is the whole page that lists them. Creates and
the self-service writes with no record id (`submit_leave_request`, `submit_legal_name_change`,
`submit_bank_change`, `set_work_week_target`, `set_leave_allowances`, `set_leave_rules`) have no
companion: the hub calls one only for a write with a record id.
