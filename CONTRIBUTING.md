# Contributing to Pi Scheduler

The extension lives in `extensions/scheduler/`. Start with `index.ts` to see how each Pi instance connects the modules.

| Change | Where to start |
| --- | --- |
| Scheduling rules, state transitions and persisted task validation | `domain/`, exposed through `scheduler-core.cjs` |
| Command and tool behavior | `commands.ts` and `tools.ts` share operations in `task-actions.ts` |
| Session startup, shutdown and prompt handling | `session-lifecycle.ts` and `turns.ts` |
| Timers, cron catch-up and task execution | `scheduler.ts` and `task-executor.ts` |
| Wake recovery, delivery and confirmation | `wake-delivery.ts` and `wake-confirmation.ts` |
| Task snapshots, locking and coordination | `runtime.ts`, `task-store.cjs` and `scheduler-coordination.cjs` |
| Rendering and widget preferences | `messages.ts`, `widget.ts` and `widget-store.cjs` |

See [the test guide](test/README.md) for coverage, isolated fixtures and real Pi tests.

```bash
pnpm install
pnpm test
PI_SCHEDULER_LIVE_TESTS=1 node --test test/live-*.test.cjs
pnpm pack --dry-run
PI_OFFLINE=1 pi --no-extensions -e ./extensions/scheduler/index.ts --list-models __unlikely_model_filter__
```

Published GitHub Releases trigger the [npm publishing workflow](.github/workflows/publish-npm.yml), which tests, checks package contents, and publishes with provenance.

[MIT license](LICENSE.md)
