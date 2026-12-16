# Security Policy

## Reporting a vulnerability

Please do **not** open a public issue for a security problem. Report it privately to the maintainers through the repository's security advisory feature or the contact in the repository profile.

Include:

- affected version and host (DSH / Antigravity / Hermes / Desktop) along with Node.js / Python versions;
- a minimal reproduction;
- impact, especially any cross-workspace leakage or secret exposure;
- whether you are willing to provide a fix.

We will acknowledge receipt, investigate, and coordinate disclosure after a fix is available.

## Security model

- Memory data stays locally on disk under each host's storage path (`$DSH_HOME/storages/memory.json` for DSH, `${PLUGIN_DATA}/memory.json` for Antigravity, and `<HERMES_ROOT>/memloom/global.json` + `<PROFILE_HERMES_HOME>/memloom/memory.json` for Hermes); the plugin does not upload data.
- Captured fields and imported text are redacted before persistence.
- Workspace scope filtering is exact; global scope is limited to preferences.
- Permanent delete, `Purge all`, `rebuild` and import `replace` are destructive operations and must be performed only through explicit user confirmation gates (DSH confirmed Host APIs, Antigravity `PreToolUse` `force_ask`, Hermes `pre_tool_call` approvals with `approvals.mode: off` hard-blocking to `/memloom`, or Memloom Desktop modals with DSH `WriteGuard`).
- Session logs remain the source of truth; plugin state is a derived knowledge store.
