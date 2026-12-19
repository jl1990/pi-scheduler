# Working on pi-scheduler

Pi extension published to npm as `@jl1990/pi-scheduler`. Entry point: `extensions/scheduler/index.ts`; pure logic lives in the `.cjs` modules beside it. `README.md` is the behavioural spec: keep it true to the code in the same change.

## Tests

- Write the failing test first, then the fix.
- Unit suite with the coverage gate (100% lines, branches and functions):

  ```sh
  TMPDIR=/dev/shm pnpm run test:coverage
  ```

- **Always also run the live tests against the installed Pi before pushing**, not only the unit suite:

  ```sh
  PI_SCHEDULER_LIVE_TESTS=1 node --test test/live-*.test.cjs
  ```

  The unit harness (`test/helpers/runtime-harness.cjs`) stubs Pi and differs from it in ways that have hidden real bugs:
  - Pi builds a **new extension instance** on `/new`, `/resume`, `/fork` and `/reload` (the loader re-evaluates modules). The harness reuses one instance, so state kept in instance memory looks like it survives a session switch when it does not. Cross-instance state belongs on `globalThis` (see `liveWakeOwners`) or on disk.
  - `session_start` carries `event.reason` (`startup`, `reload`, `new`, `resume`, `fork`); the harness sends `{}` unless a test passes one.
  - Pi copies the UI context's methods, so a `Proxy` UI stub does not work in live tests; list the methods.
- Any change to lifecycle, session switching, wake delivery or the widget needs a `test/live-*.test.cjs` case that reproduces it in real Pi (`test/helpers/live-pi-session.cjs` takes `agentDir`, `sessionStartEvent` and `uiContext` for that). Before trusting a new live test, check it fails on the old code.
- Pi's own source is in `node_modules/.pnpm/@earendil-works+pi-coding-agent@*/node_modules/@earendil-works/pi-coding-agent/dist`: read it rather than assuming how Pi calls the extension.
- See `test/README.md` for the environment variables the live tests accept.

## Reviews and merges

- On our own PRs Copilot does not review automatically. Before merging, run an independent review of the final diff, and on contributors' PRs wait for Copilot's review of the last commit.
- Keep commits and PR text free of AI attribution.
