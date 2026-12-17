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

- Memory stores are local by default. DSH uses `$DSH_HOME/storages/memory.json`, AGY uses `${PLUGIN_DATA}/memory.json`, and Hermes uses `<HERMES_ROOT>/memloom/global.json` and `<PROFILE_HERMES_HOME>/memloom/memory.json`. Index entries, tool results and consolidation inputs may reach the model service selected by the host.
- Capture and worklog text are redacted. Redaction of explicit writes, Dream output and imported text is enabled by default. Treat exports and backups as sensitive.
- Global scope allows only `profile` and `preference`. Workspace recall uses exact normalized keys. Hermes bots under the same root share global and matching workspace memories. Without a workspace, Hermes still recalls the current bot and global records. `import-user-md` writes the entire file as an active global profile visible to other bots.
- Permanent delete, `Purge all`, `rebuild` and import `replace` are destructive operations and must be performed only through explicit user confirmation gates (DSH confirmed Host APIs, Antigravity `PreToolUse` `force_ask`, Hermes `pre_tool_call` approvals with mandatory fallback to `/memloom` for review, permanent deletion, purge and replace import when approvals are off, or Memloom Desktop modals with DSH `WriteGuard`).
- Session logs are authoritative for session events. User-created, edited, imported and approved memories need independent backups. Rebuilding derived data cannot recover them.
