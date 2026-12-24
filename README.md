# Pi Scheduler

**Run checks on a schedule. Wake the agent when there’s something to do.**

Schedule shell commands, agent prompts, and reminders inside [Pi](https://github.com/earendil-works/pi). Commands run directly and bring their output back to the agent when your wake policy matches.

> “Run the tests every five minutes. Wake yourself if they fail. Stop after ten runs.”

## Why this package?

Pi Scheduler focuses on **scheduled actions**: run a command, capture stdout/stderr, and trigger a follow-up on success or failure. Execution limits, persistent tasks, and atomic claims let multiple Pi processes share scheduled work.

Prompt loops suit checks that need agent judgment every time. Broader packages such as [pi-loop](https://github.com/trvon/pi-loop) also provide workflows, event triggers, orchestration, and command monitoring. Choose Pi Scheduler when you want a focused scheduler for commands, prompts, and reminders.

**Pi must be running for tasks to fire.** Tasks persist across restarts, but this package does not run an always-on daemon.

## Get started

```bash
pi install npm:@jl1990/pi-scheduler
```

Restart Pi or run `/reload`. After an upgrade, restart every open Pi: `/reload` can leave parts of the old version loaded. Ask for a scheduled task in plain language, or try:

```text
/remind 20m take a break
/schedule prompt 5m :: Check whether the deployment has finished.
/schedules
```

A compact widget below the editor shows how many tasks are scheduled and the next three. It starts expanded by default; click it (in Pi's default fullscreen mode) or run `/schedule-widget toggle` to collapse it to a single line with the next task. Changes made with `/schedule-widget` or by clicking the widget persist across restarts in `widget.json` beside `tasks.json` (`widget-preference.json` if the state file is itself named `widget.json`). The scheduler refuses to replace a `widget.json` that looks like task state, for example another Pi's, and reports the failed save instead. It checks and writes under the same file lock the task state uses, so another Pi cannot write its tasks there in between. Set `PI_SCHEDULER_WIDGET` to `collapsed`, `expanded`, or `off` to choose the startup mode explicitly.

## Example: run tests, investigate failures

Ask Pi to schedule this, or use these arguments with its `schedule_task` tool:

```json
{
  "action": "shell",
  "type": "interval",
  "schedule": "5m",
  "command": "npm test",
  "timeoutMs": 120000,
  "wakeOn": "failure",
  "failurePrompt": "Review the test output, diagnose the failure, and report the cause.",
  "maxRuns": 10,
  "scope": "cwd"
}
```

Use a test command that finishes rather than entering watch mode. Every five minutes, the scheduler runs it and captures the result:

- **Pass:** no agent turn and no start or completion notices (runs still update the widget and task history; pass `quiet: false` to restore notices).
- **Non-zero exit or timeout:** wake the agent with stdout/stderr to investigate.
- **Ten executions:** disable the task automatically.

For recurring shell tasks, `stopOn` may be `success`, `failure`, or `never` (the default). It disables recurrence after the matching result; non-zero exits, timeouts, and killed commands count as failures. A run interrupted because Pi exited has no result, so `stopOn` ignores it, although it counts towards `maxRuns`. `stopOn` is independent of `wakeOn`.

Recurring tasks do not stop when an external goal completes unless configured with `stopOn`. Cancel them when finished, or bound them with `maxRuns`.

Use `expiresIn: "2h"` to stop starting new runs after two hours. The absolute deadline persists across restarts. Expiry is silent and visible as `expired` in task history; an already-running command finishes with its usual wake policy. Renew an expired task with a new `expiresIn`, or set it to `null` in `manage_scheduled_task` to clear the deadline and resume it.

## Scheduling options

| Option | Choices |
| --- | --- |
| Action | `shell` runs a command; `prompt` wakes the agent; `notify` shows a reminder; `message` adds a custom message |
| Schedule | `once`: `5m`, `tomorrow at 9am`, ISO datetime; `interval`: `30s`, `5m`, `1h`; `cron`: `0 0 9 * * 1-5` (weekdays at 9am) |
| Scope | `session` (default): creating session; `cwd`: sessions in the project directory where the task was created or moved to this scope, even if its command runs in another `cwd` (for tasks created by 0.11.1 or earlier, the task's `cwd`); `global`: any session |
| Limits | `maxRuns` caps executions, and a task that reached it needs a higher `maxRuns` to run again (one that 0.11.1 enabled without it is stopped when its state is loaded); `timeoutMs` bounds each shell command (at most 2147483647, about 24 days); `expiresIn` sets a positive lifetime (for example `2h`) |
| `stopOn` | For shell actions, stop recurrence after `success`, `failure`, or `never` (default) |
| `quiet` | For shell actions, suppress start notifications and non-waking completion notices; defaults to `true` for recurring (`interval`/`cron`) tasks whose `wakeOn` is not `always`; update with `quiet: null` to return to that default |
| `backoff` | Interval-only `{ "factor": 2, "maxInterval": "15m" }` grows the delay after each execution, up to the cap |

Backoff applies to every outcome and persists across restarts. Updating the schedule or backoff, or explicitly enabling a task, resets the delay to the base interval. Set `backoff: null` to return to a fixed interval; remove it explicitly when switching to cron or once. Execution limits still count runs normally.

Cron uses `croner`; six-field expressions with seconds are recommended. Malformed tokens like `3*` or `SUN6` are rejected rather than interpreted as a different schedule. Use `session` scope when a follow-up must return to a specific session. For shared scopes, the process that claims the task receives the follow-up. In print and JSON mode (`pi -p`, `pi --mode json`), Pi runs only the tasks of its own session: `cwd` and `global` tasks are left for a session that can deliver their follow-up. Programs that embed Pi through its SDK count as print mode unless they set a mode when they bind extensions.

### Shell wake policy

| `wakeOn` | Wake the agent when… |
| --- | --- |
| `failure` | The command exits non-zero or is killed/times out |
| `success` | The command exits 0 without being killed |
| `always` | Any run finishes |
| `never` | Never; just record the result |
| `change` | After the first run, when stdout, stderr, exit status, or killed/timeout state changes |

Use `successPrompt` or `failurePrompt` for outcome-specific instructions, or `followUpPrompt` for either outcome. The wake policy is checked first. Without an explicit policy, supplying a prompt defaults to `always`; otherwise the default is `never`. An explicit matching policy without a custom prompt uses a default review instruction. Adding a prompt to an existing task does not change its `wakeOn`.

Recurring (`interval` and `cron`) shell tasks with `wakeOn` other than `always` run quietly by default: neither the start notification nor the non-waking completion message is emitted, so repeated polling runs do not grow session context or scrollback. One-shot (`once`) tasks keep both notices by default, since their single completion message is the only report of how the command finished. Run history (`list_scheduled_tasks` with `includeHistory: true`, which shows each run's exit code), the scheduler widget, and waking runs are unaffected. When a quiet run that does not wake the agent changes outcome, the scheduler shows a UI-only notification that never enters the session: a warning when the command starts failing (with its exit code; informational for `wakeOn: "success"`, where failing is the waiting state) and an informational notice when it passes again. A first run is reported only if it fails, and runs with an unchanged outcome stay silent. Pass `quiet: false` to opt back into start and completion notices, or `quiet: true` on a `wakeOn: "always"` task to suppress the start notification. Terminal control codes are removed from command output before it is stored, shown or sent to the agent.

When a wake fires while the agent is busy, the scheduler holds it until the turn settles and the session is idle rather than pushing it into Pi's follow-up queue, so aborting a turn (Esc or `ctx.abort()`) or editing queued drafts with Alt+Up cannot move a scheduled wake into the input editor or discard it. Held wakes are recorded as `pending` until sent to an idle session. Wakes also wait while Pi prepares a prompt you just sent, for at most 30 seconds, and, for the prompt of its command line, while Pi launches and usually up to 3 seconds after. A prompt task, or a message task that starts a turn, that comes due in that time runs when it is over; if the session ends first, the task stays pending for the next session that can run it (a cron task, within the catch-up limits below). A task less than 15 seconds from its `expiresIn` deadline, or a cron task that close to the end of its catch-up window or with catch-up disabled, has no such second chance: it runs when due and only its wake waits. If another extension takes long to handle your input, load the scheduler before it, because Pi tells extensions about it one after the other. Quitting or switching sessions discards the held wakes and marks them `session-suppressed`. `/reload` keeps them, and the wake of a command that was running, and delivers them afterwards. Print and JSON mode never start a turn for a wake: it stays `pending` until the session is opened again. Both need a session file. If the scheduler cannot save that suppression before Pi exits or you return to the session, the wake is delivered when the session resumes.

For sessions with a session file, the scheduler saves pending wakes in `tasks.json` in the same transaction as the completed run. This includes shell results awaiting dispatch, prompts held while busy, and held messages that trigger a turn. The queue retains the original content, including any shell output in the wake, independently of the ten-entry run history. Sessions without a session file keep held wakes in memory only. The scheduler writes `tasks.json` readable only by your user, because it holds prompts and command output.

After a crash, only the session that ran the task can recover its pending wakes, even for global and directory-scoped tasks. Recovery retries the notification without running the command again. If Pi exits after accepting a wake but before the scheduler saves the acknowledgement, the notification may arrive twice. An explicit delivery error is recorded as `failed` and is not retried.

The scheduler identifies a wake owner by process ID and scheduler instance ID. A restarted Pi can recover a wake even when it gets the same process ID as before. The same holds for a task left running by a Pi that crashed. On Linux, the scheduler also saves when the owner's process started, so it notices when the OS gives the process ID of a dead owner to another program. It cannot tell on other systems, on one without `/etc/machine-id`, for an owner saved by 0.11.1 or earlier, or when the owner ran in another container: the wake or the running task then looks owned until that program ends. At session startup and on each periodic refresh, the scheduler discards wakes older than seven days and records `wake=expired` in the run history, unless a scheduler in the same Pi process holds them. A scheduler in another process that still holds such a wake in memory delivers it anyway. This does not expire the task itself. Older records without a creation date get a full seven days starting at migration.

`change` stores a SHA-256 fingerprint of the complete shell result, before truncation and before terminal control codes are removed, in task state. The first run establishes the baseline without waking; repeated identical results stay quiet. Editing the command, working directory, or opting into `change` starts a new baseline. If that first run matches `stopOn`, the task stops silently; use `success` or `failure` when the stopping result must wake the agent.

**Exit status matters.** A command that prints a failed CI pipeline may still exit 0. For CI polling, use a command or wrapper that maps pipeline states to the intended exit status; pending is not automatically a separate state.

## Manage tasks

Ask Pi to list, update, disable, or remove tasks. Its tools are `schedule_task`, `list_scheduled_tasks`, `cancel_scheduled_task`, and `manage_scheduled_task`.

Cancelling, disabling, or removing a running shell task requests a stop through Pi's executor. This also works after `/reload` or a session switch. For a shared task running in another Pi process, the owner sees the request on its next state refresh. If the stop is recorded before completion, no command result or follow-up is sent. When retained, the stopped attempt appears as `cancelled` in history and does not consume `maxRuns`. Re-enabling a task lets future attempts run; it does not undo a stop already requested for the old attempt.

Pi's executor signals the direct shell process; commands that launch separate subprocesses can leave those subprocesses running. Stopping cannot undo side effects that have already happened. An expiry deadline still prevents new starts rather than stopping an in-flight command.

Completed runs keep a compact history of the latest 10 attempts (timestamps, duration, outcome, and wake disposition). Use `list_scheduled_tasks` with `includeHistory: true` (and optionally `id`) to inspect it; the default listing remains compact. The wake dispositions that track delivery are:

- `pending`: delivery is still waiting: for a busy turn to end, for `/reload` to finish, or for the owning session to be opened again.
- `dispatching`: the wake was sent to an idle session, but Pi has not confirmed that its turn started. It normally becomes `delivered` moments later. Pi does not tell extensions when it rejects a send, so a wake that stays `dispatching` probably never reached the agent. It is not sent again, because the scheduler cannot rule out that it did.
- `delivered`: Pi started a turn with the wake. This does not mean that the model answered or that the turn finished.
- `failed`: Pi refused the wake immediately; the history includes the error. If a prompt or message task is sent directly, without waiting, the run itself is recorded as an error instead.

Versions up to 0.11.1 recorded `delivered` as soon as the wake was sent.

```text
/schedules                       # active tasks
/schedules all                   # include inactive tasks
/schedules history               # show compact run history
/schedule-cancel <id-or-prefix>
/schedule-enable <id-or-prefix>
/schedule-disable <id-or-prefix>
/schedule-remove <id-or-prefix>
/schedule-cleanup
/schedule-widget [on|off|collapse|expand|toggle]
```

To create tasks directly:

```text
/schedule [notify|prompt|shell|message] [once|interval|cron|every] <schedule> :: <payload>
```

Task ids accept a unique prefix; an ambiguous prefix is rejected. `::` is optional for one-shot and interval schedules (`/schedule prompt every 5m check CI`) but required for cron. A date-only schedule such as `2026-12-01` means local midnight. A date with other words in it (`end of March 2027`), or a day that does not exist (February 30), is rejected. Without `::`, the longest start of the text that is a valid time is the schedule and the rest is the payload; a clock time followed by another date (`10:00 Dec 25 pay rent`), a date followed by a time it does not include (`2027-12-25 at 10:00 pay rent`), or a time followed by a common time zone it does not include (`10:00 CET call`), is rejected. Commands, prompts, and messages keep their line breaks and spacing.

## Persistence and recovery

Tasks live in `~/.pi/agent/state/scheduler/tasks.json` (or `PI_SCHEDULER_STATE_FILE`). The `widget.json` preferences live beside it. Pi processes share the state through atomic transactions and refresh it every five seconds.

Each running shell task holds a lock beside `tasks.json` and a second lock outside the scheduler folder until Pi saves the outcome. The second lock protects the command if you restore the entire scheduler folder. Pi tries the parent directory, then the system temporary directory, then your home directory. Read-only directories are fine if Pi can check for existing locks. If permissions prevent that check in any of the three locations, or Pi cannot create an external lock, Pi leaves the shell task pending and names the directory in an error, once for each task. Restore access to that directory. If it is a temporary directory of another user, start every Pi with `TMPDIR` set to one that it can open. Pi keeps trying in the meantime. The usual cron catch-up limits and `expiresIn` deadlines apply.

For this protection to work, all Pi instances must share the same state path and access to the same lock locations. Restoring both lock locations at once removes this protection. A crash can leave empty lock directories behind. If Pi cannot remove one, it uses the next location, and that task starts 5 to 10 seconds late each time. Other tasks can still run. Restart all Pi processes after upgrading so that every scheduler uses the locks.

When Pi detects a restore, it gives each command owner time to reclaim its task and record the result. Shell tasks may wait 10 to 15 seconds. The optional `restoredAt` timestamp lets other Pi processes recognize the restore after a save. Clock differences can also trigger a wait. Repeated writes cannot keep extending the wait for the same attempt. A task whose `expiresIn` deadline passes while waiting expires without running.

If the backup changes a command, the replacement waits for the old command to finish. Cancelling or disabling the restored task stops its running command. If the restored file omits a running task, its owner still lists it and can cancel or remove it. Restoring a backup can replay completed work. The lock protects against overlapping executions, and cannot undo effects of commands that ran before a crash.

A reported loss of the state lock fails the affected transaction instead of terminating Pi. Background storage failures are contained: failed claims retry after a successful refresh rather than immediately, and attempts unable to save completion or failure are recovered as interrupted once storage is available.

Overdue one-shot and interval tasks run on restart, and within a few seconds after the computer wakes from sleep. At startup, and when an occurrence is missed while Pi runs, cron catches up the most recent missed occurrence per task, newest first, within the limits below. If a command lock is busy or cannot be acquired, the scheduler tries the next eligible task without counting the blocked command against the limit. A missed prompt selected for catch-up keeps its place if a command in the same batch runs past the catch-up window. Its own expiry still applies. The catch-up limits may not apply to an occurrence that came due while the computer slept with Pi open. Unless another task runs first, its timer runs it within about 30 seconds after waking. A recurring task over the limit runs at its next occurrence. One with no occurrence left stays pending: a later session runs it within its own limits, or ends it as `failed` once it is outside the time window or catch-up is disabled.

| Environment variable | Default |
| --- | --- |
| `PI_SCHEDULER_CATCHUP_WINDOW_H` | `24` hours |
| `PI_SCHEDULER_CATCHUP_MAX` | `5` tasks per session start (a `/reload` is one too), including those caught up later in that session; `0` disables cron catch-up |

Set `PI_SCHEDULER_WIDGET` to `collapsed`, `expanded`, or `off` (case-insensitive) to set the widget's startup mode. When set to a valid value, it overrides `widget.json` when Pi starts and on `/reload`. `/schedule-widget` and click toggles still work live, and a session switch (`/new`, `/resume`, `/fork`) keeps the current mode instead of re-applying the variable; unset or unrecognized values fall back to `widget.json`, then `expanded`.

Interrupted executions are recorded as failed: one-shot tasks are not retried (unless you rescheduled them while they ran), while recurring tasks are rescheduled. For an interrupted one-shot shell attempt, `wakeOn: "failure"` or `"always"` queues a follow-up for the persisted Pi session that actually ran it (even for `cwd` and `global` tasks). If another session recovers the task first, the follow-up stays pending until its owner returns. A task that was rescheduled while it ran gets no such follow-up, as it runs again. It uses `failurePrompt`, then `followUpPrompt`, then the default instruction. If the policy does not wake the agent (`never`, `success`, or `change`), the owner instead gets a message in the session without starting a turn, recorded as `wake=notified` in task history. An interruption is not evidence of success or of a changed result. No message is sent when the execution owner cannot be identified.

The follow-up reports an unknown command outcome, not a confirmed exit code or termination. Delivery is attempted at most once: if Pi exits during dispatch or rejects the send, history remains at `wake=dispatching` rather than risking a duplicate wake. Shell commands run with your local user permissions.

## Development

```bash
pnpm install
pnpm test
pnpm pack --dry-run
PI_OFFLINE=1 pi --no-extensions -e ./extensions/scheduler/index.ts --list-models __unlikely_model_filter__
```

Published GitHub Releases trigger the [npm publishing workflow](.github/workflows/publish-npm.yml), which tests, checks package contents, and publishes with provenance.

[MIT license](LICENSE.md)
