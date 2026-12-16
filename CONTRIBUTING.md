# Contributing

Thanks for improving memloom.

## Development environment

- Node.js `>=24.9.0`
- Python `>=3.11` (for Hermes Agent plugin unit tests)
- pnpm (see `packageManager`-independent setup in README)
- Windows, macOS and Ubuntu are supported by CI.

```bash
pnpm install
pnpm lint
pnpm typecheck
pnpm test
python -m unittest discover -s tests/hermes -p "test_*.py"
pnpm build
pnpm build:agy
pnpm build:hermes
pnpm build:desktop
pnpm build:desktop:plugins
pnpm pack:check
pnpm pack:agy:check
pnpm pack:hermes:check
node scripts/pack-desktop-check.mjs --require-bundled
pnpm format:check
```

## Required checks

Every change must pass lint, typecheck, tests, build and formatting before review. New behavior needs tests; bug fixes need a test that fails without the fix. Do not claim verification that was not run.

## Dependency policy

`zod` must match the exact version pinned by the `@deepseek-ai/dsh-*` packages it runs beside (currently `4.6.6` for DSH `0.2.2-rc.5`). Those packages declare `zod` as a plain dependency with an exact version, so a differing root version makes pnpm install two copies and `createTypertRemoteInfo` then rejects the root instance at `src/remote-spec.ts` with TS2345. Dependabot ignores `zod` for this reason: re-align it only when retargeting DSH, and never force it with a pnpm override — an override does not travel with the published `.tgz`, so the shipped plugin would still pull its own copy next to the host's.

## Commit convention

Use Conventional Commits in English:

- `feat(scope): ...`
- `fix(scope): ...`
- `docs: ...`
- `test: ...`
- `chore: ...`

Keep each commit a coherent, reviewable unit. Do not commit `node_modules`, `dist`, coverage, `.codegraph`, `.agents` or secrets.

## Pull requests

- Keep changes focused and explain user-visible behavior changes.
- Update README/CHANGELOG when behavior changes.
- Do not change the public API, license or release channel without maintainer approval.
