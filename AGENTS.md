# Working on pi-scheduler

Before pushing, always run the tests against the real Pi, not only the unit suite:

```sh
PI_SCHEDULER_LIVE_TESTS=1 node --test test/live-*.test.cjs
```

The unit harness stubs Pi and has hidden real bugs: for example, Pi builds a new extension instance on every session switch and the harness does not.
