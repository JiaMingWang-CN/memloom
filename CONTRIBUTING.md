# Contributing

Thanks for improving memloom.

## Development environment

- Node.js `^24.22.3 || >=26.13.1`
- Python `>=3.11` (for Hermes Agent plugin unit tests)
- pnpm 12 (matching CI)
- Windows, macOS and Ubuntu are supported by CI.

```bash
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm test
python -B -m unittest discover -s tests/hermes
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

`zod` must match the exact version pinned by the `@deepseek-ai/dsh-*` packages it runs beside (`4.6.6` for DSH `0.3.0-rc.4`). A different version installs a second copy and causes `createTypertRemoteInfo` in `src/remote-spec.ts` to reject the root instance with TS2345. Dependabot ignores `zod` version updates. Update the dependency pin when retargeting DSH because pnpm overrides do not travel with the published `.tgz`.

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
