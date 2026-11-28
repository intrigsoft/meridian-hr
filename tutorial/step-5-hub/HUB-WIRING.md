# Wiring Meridian into DioscHub

After the adapter is running (`mcp-adapter`, port 5175), configure the hub:

1. **Mint an admin API key** with the `auth:bind` scope (an Owner creates it in the portal).
   It lives on the **adapter** (`HUB_API_KEY`): the adapter performs the hub bind. The hub's
   break-glass admin token cannot bind.
2. **Register the MCP server**: MCP servers → add, name **`meridian-mcp`** (it must match the
   adapter's name), URL `http://<host>:5175/mcp` (Streamable HTTP), **no static auth**.
   Credential-less = the hub forwards each session's bound handle as the `Authorization` header.
3. **Create/attach the Assistant**, restart the hub so it scans the tools, and grant the
   adapter's tools to the roles you want (`employee`, `manager`, `hr`: the role names Meridian
   binds). Meridian's own RBAC still gates every action through the front door.
4. **Approval-gate** the writes you consider irreversible in the role's approval policy. For
   the before-state, set each write's companion read (the adapter README lists the pairs).
5. **Test users** (optional): set `DIOSC_TEST_USERS` on the adapter, and the hub's admin can
   test the assistant as one of those Meridian users (adapter README, *Test users*).

In Meridian, set `meridian.diosc.mcp-url` to the adapter's base URL and
`meridian.diosc.mcp-admin-key` to the adapter's `MCP_ADMIN_KEY`.
