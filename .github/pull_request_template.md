## Summary

<!-- What changed and why? -->

## Verification

- [ ] `pnpm lint`
- [ ] `pnpm typecheck`
- [ ] `pnpm test`
- [ ] `python -B -m unittest discover -s tests/hermes`
- [ ] `pnpm build`, `pnpm build:agy`, `pnpm build:hermes`, `pnpm build:desktop` and `pnpm build:desktop:plugins`
- [ ] `pnpm pack:check`, `pnpm pack:agy:check`, `pnpm pack:hermes:check` and `node scripts/pack-desktop-check.mjs --require-bundled`
- [ ] `pnpm format:check`

## Checklists

- [ ] Behavior changes are reflected in both README files, the relevant guides and CHANGELOG.
- [ ] No secrets, personal data, build output or local tool directories are included.
- [ ] Tests cover new behavior or the bug fix.
