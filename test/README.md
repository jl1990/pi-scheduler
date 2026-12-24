# Running tests

Run `pnpm test` with Node.js 24+ (the runtime fixtures use `node:module.stripTypeScriptTypes`). The multiprocess tests require a POSIX system and `bash`.

The default suite covers core policies, extension lifecycle, in-flight edits, cancellation, expiry, history, and shared-store contention/recovery using separate Node processes. Those fixtures stub Pi's API; the multiprocess fixture executes real shell commands.

To also test the installed Pi SDK, run:

```sh
PI_SCHEDULER_LIVE_TESTS=1 pnpm test
```

Pi is discovered from `pi` on PATH. Set `PI_SCHEDULER_PI_PACKAGE` to its package directory if needed. If Pi's installation cannot resolve its TypeBox peer, set `PI_SCHEDULER_TYPEBOX_PACKAGE` to the absolute path of that installation's `typebox/value` module entry file.

The live tests load the extension through Pi, inspect its registered schemas, and execute scheduled shell commands including a timeout and cancellation of a real process. They use isolated temporary state and never call a model provider. They are explicitly skipped unless enabled.

`test/live-wake-invariant.test.cjs` drives real Pi turns: a turn is held busy, a scheduled wake fires, the turn is aborted (Pi's Esc handler) or the queue is edited (Alt+Up), and the test checks that scheduler text never enters Pi's queues or the editor and reaches the model exactly once after the session settles. It also loads `test/fixtures/retry-after-settle.ts`, an extension that retries a turn after awaiting in `agent_settled`. `agent.prompt` is wrapped to record the messages and hold the first turn, but Pi's own agent loop still runs. `startLivePi` blocks the model request, so no provider is contacted even with a provider key in the environment, and no patched Pi build is needed.

`test/live-wake-confirmation.test.cjs` pauses Pi while it prepares a run, then lets it start or makes it fail, and checks that a wake is `delivered` only once its turn starts. `pi.sendMessage` returns normally in both cases.

`test/live-widget-session-switch.test.cjs` opens a new Pi session over the same state for `/new` and `/reload`, as Pi does with a new extension instance each time, and checks that the widget mode follows the live choice on a switch and `PI_SCHEDULER_WIDGET` on a reload. The unit harness reuses one instance, so it cannot show this.

`test/live-widget-mouse.test.cjs` mounts the scheduled-actions widget in real pi-tui containers, clicks it through them, and checks that its lines fit the terminal width.

The unit harness fails any test in which the scheduler sends a user message: wakes must always be custom `scheduled-task` messages. It emits `message_start` for each wake, as Pi does when a turn starts; set `runtime.startsTurns = false` to reproduce a run that Pi rejects without telling the extension.

## Finding tests

- The `core-*.test.cjs` suites exercise parsing, validation, task transitions, restoration and output through the public CommonJS entry point.
- The `lifecycle-*.test.cjs` suites control timers and store transactions with `helpers/lifecycle-runtime.cjs`. For simultaneous extension instances over a single file, use `helpers/shared-state.cjs`.
- Both runtime fixtures load the extension through `helpers/load-extension.cjs`. Use named imports for local TypeScript dependencies and keep the default export in `index.ts`. Pi and platform bindings come from the sandbox. Each extension gets its own module cache.

## Coverage

`pnpm test:coverage` runs the unit suite (not the live tests, whose Pi-loaded copy of `index.ts` would distort the numbers) and fails below 100% lines, branches and functions. Code that cannot run is removed; what remains uncoverable (hand-edited or legacy state and cross-process races) carries a `node:coverage` comment with its reason. CI enforces the gate on Node 26, where those comments count for branches and functions; the lcov reporter still lists ignored branches.

Node merges the coverage files of each test process in directory order, and the merged branch count depends on that order. If your temporary directory is on ext4, a run can report a covered branch as missing. Put it on tmpfs to get a stable result, as CI does: `TMPDIR=/dev/shm pnpm test:coverage`.

Races around shared state are driven deterministically by wrapping the store through the harness's `require` override (see `test/helpers/lifecycle-runtime.cjs` and `test/interrupted-wake-race.test.cjs`).

These tests do not prove exactly-once wake delivery across crashes, nor do they exercise a real model's response to a wake.
