# Configuration

Set these variables in the environment that launches Pi. Restart every open instance after upgrading Pi Scheduler.

| Variable | Default | Effect |
| --- | --- | --- |
| `PI_SCHEDULER_STATE_FILE` | `~/.pi/agent/state/scheduler/tasks.json` | Path to the task state shared by Pi processes. |
| `PI_SCHEDULER_WIDGET` | Saved preference, then `expanded` | Choose `collapsed`, `expanded` or `off` at startup and on `/reload`. |
| `PI_SCHEDULER_CATCHUP_WINDOW_H` | `24` | Maximum age in hours of a missed cron occurrence eligible for catch-up. |
| `PI_SCHEDULER_CATCHUP_MAX` | `5` | Maximum cron tasks caught up per session start, including later refreshes. Set to `0` to disable catch-up. |

For example, start Pi with a compact widget and catch up only the last two hours of missed cron runs.

```bash
PI_SCHEDULER_WIDGET=collapsed PI_SCHEDULER_CATCHUP_WINDOW_H=2 pi
```

## Widget controls

The expanded widget shows the task count and the next three tasks. The collapsed view shows the count and next task. Click the widget in Pi’s default fullscreen mode or use these commands.

| Command | Effect |
| --- | --- |
| `/schedule-widget on` or `/schedule-widget off` | Show or hide the widget. Scheduling continues either way. |
| `/schedule-widget collapse` or `/schedule-widget expand` | Choose a layout. |
| `/schedule-widget toggle` | Switch layouts. |

At startup and on `/reload`, a recognized environment value takes precedence over the saved preference. Values are case-insensitive. Session switches (`/new`, `/resume`, `/fork`) keep the current layout.

Clicks and commands save preferences in `widget.json` beside the state file. If the task file itself is named `widget.json`, preferences use `widget-preference.json`. The scheduler checks the destination under a file lock and refuses to overwrite a file that looks like task state.

## Pi modes

Interactive and RPC sessions can start follow-up turns. Print (`pi -p`) and JSON (`pi --mode json`) sessions run only their own session-scoped tasks. They cannot start an extra turn. Prompts and wakes that need a turn can wait for the saved session to reopen. See [delivery and recovery](persistence.md).

If you embed Pi through its SDK, specify the mode when binding extensions. Omitting it gives the scheduler print-mode behavior.
