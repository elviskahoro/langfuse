# Bombadil

[Bombadil](https://github.com/antithesishq/bombadil) explores the Langfuse UI
(sign-in, traces, sessions, prompts, datasets, settings) against the e2e stack
(`deploy/e2e/stack.sh`) with fixture traces seeded by `seed.sh`, and checks the
default properties (no HTTP error codes, no unhandled promise rejections).
Uncaught exceptions and console errors are not asserted: Next/React emit
framework noise on every page.

```bash
rwx run .rwx/bombadil.yml --target bombadil-ui --init sha=<commit> --wait
```

Artifacts (traces, `bombadil browser inspect <dir>`) land in the run's artifacts.
Chrome (Chrome for Testing) and Bombadil are pinned with checksums in
`.rwx/bombadil.yml`; bump version and sha256 together.

## For agents

- Run and debug via `rwx` (see "RWX CI" in `.agents/AGENTS.md`); push first.
- A green run means no violations in the time limit, not that every page was
  covered: read `rwx logs <run-id> --task bombadil-ui` and check the actions
  reach `/project/e2e-proj/*` after sign-in.
- Edit properties/actions in `specification.ts`; seed data in `seed.sh`.
