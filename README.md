<p align="center">
  <img src="docs/assets/pi-scheduler.svg" width="112" height="112" alt="Pi Scheduler">
</p>

<h1 align="center">Pi Scheduler</h1>

<p align="center">
  <strong>Run checks on a schedule. Wake the agent when there’s something to do.</strong><br>
  Schedule shell commands, prompts and reminders inside <a href="https://github.com/earendil-works/pi">Pi</a>.<br>
  Let routine checks run without spending a model turn on every result.
</p>

<p align="center">
  <a href="#get-started"><strong>Get started</strong></a> ·
  <a href="#run-tests-until-the-first-failure">Example</a> ·
  <a href="#guides">Guides</a> ·
  <a href="https://www.npmjs.com/package/@jl1990/pi-scheduler">npm</a>
</p>

<p align="center">
  <a href="https://github.com/jl1990/pi-scheduler/releases/latest"><img alt="Latest release" src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fapi.github.com%2Frepositories%2F1289891434%2Freleases%2Flatest&amp;query=%24.tag_name&amp;label=release&amp;color=2674ba&amp;style=flat-square"></a>
  <a href="https://github.com/jl1990/pi-scheduler/actions/workflows/test.yml"><img alt="Tests on main" src="https://github.com/jl1990/pi-scheduler/actions/workflows/test.yml/badge.svg?branch=main"></a>
  <a href="https://github.com/jl1990/pi-scheduler/blob/main/LICENSE.md"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-7254b3?style=flat-square"></a>
</p>

> Run the tests every five minutes. If they fail, show me what broke and stop polling. Stop after ten runs even if they all pass.

**Pi must be running for tasks to fire.** Tasks survive restarts. When Pi starts again, it checks for missed work.

## Get started

```bash
pi install npm:@jl1990/pi-scheduler
```

Restart Pi or run `/reload` after installation. **After an upgrade, restart every open Pi instance** so they all use the same code and locking rules.

Try these commands in a saved Pi session.

```text
/remind 20m take a break
/schedule prompt 5m :: Check whether the deployment has finished.
/schedules
```

The reminder shows a notification. The prompt starts an agent turn. The last command lists your active tasks. A widget below the editor shows the next three. Click it in fullscreen mode or run `/schedule-widget toggle` to collapse it.

## Run tests until the first failure

Ask Pi in plain language using the example above, or supply these arguments to the `schedule_task` tool.

```json
{
  "action": "shell",
  "type": "interval",
  "schedule": "5m",
  "command": "npm test",
  "timeoutMs": 120000,
  "wakeOn": "failure",
  "failurePrompt": "Review the test output, diagnose the failure, and report the cause.",
  "stopOn": "failure",
  "maxRuns": 10,
  "scope": "cwd"
}
```

Use a test command that exits on completion. Here’s how a session might unfold.

```text
09:05   ✓ Pass      Record the result quietly
09:10   ✓ Pass      Keep polling
09:15   ✗ Exit 1    Stop polling and wake Pi with the test output
```

A timeout also counts as a failure. After ten runs the task stops even if every run passed.

`wakeOn` controls when the agent gets involved. `stopOn` controls when polling ends. To keep checking after a failure, omit `stopOn`. To bound the lifetime of a task, add `"expiresIn": "2h"`. A command already running at the deadline can finish.

## Choose when to wake the agent

| Shell policy | When Pi starts a follow-up turn |
| --- | --- |
| `failure` | The command exits nonzero, times out or is killed. |
| `success` | The command exits with code zero without being killed. |
| `always` | Each time a command returns a result. |
| `never` | No follow-up. The result still appears in history. |
| `change` | Standard output, standard error, exit code or killed status differs from the previous run. The first run sets the baseline. |

When creating a shell task, a follow-up prompt defaults `wakeOn` to `always`. Otherwise it defaults to `never`. Set the policy explicitly when you only want certain results. For CI checks, make sure your command returns a meaningful exit code. Printing “failed” and exiting zero counts as success.

## Manage tasks in Pi

| Command | Purpose |
| --- | --- |
| `/remind 20m take a break` | Show a one-time reminder. |
| `/schedule prompt tomorrow at 9am :: Review open PRs` | Ask the agent to act later. |
| `/schedules` | List active tasks and their IDs. |
| `/schedules all` | Include inactive tasks. |
| `/schedules history` | Inspect the last ten attempts per task, including exit codes and wake status. |
| `/schedule-disable <id>` | Pause a task. |
| `/schedule-enable <id>` | Resume an eligible task. |
| `/schedule-cancel <id>` | Cancel a task and keep its record. |
| `/schedule-remove <id>` | Delete a task. |
| `/schedule-cleanup` | Remove disabled and finished tasks visible in this session. |
| `/schedule-widget toggle` | Switch between the expanded and compact views. |

A unique ID prefix works too. You can also ask Pi to manage tasks using `schedule_task`, `list_scheduled_tasks`, `cancel_scheduled_task` and `manage_scheduled_task`.

## Before scheduling unattended work

- **Choose the right session.** The default `session` scope needs a saved session. With `cwd` or `global`, the Pi instance that claims a task receives its follow-up.
- **Check permissions and output.** Shell commands run with your local permissions. Output can be stored in `tasks.json` and sent to the model. Avoid printing secrets.
- **Bound recurring work.** Use `maxRuns`, `expiresIn` or `stopOn`. Cancelling requests a stop, but child processes may survive and completed side effects remain.
- **Check delivery in history.** A busy Pi holds wakes until it is idle. `delivered` means Pi started a turn. A model response can still fail.

## Guides

- [Scheduling](https://github.com/jl1990/pi-scheduler/blob/main/docs/scheduling.md) covers command syntax, cron, scope, limits and backoff.
- [Wake policies](https://github.com/jl1990/pi-scheduler/blob/main/docs/wake-policies.md) explains quiet runs, prompts and delivery states.
- [Configuration](https://github.com/jl1990/pi-scheduler/blob/main/docs/configuration.md) lists environment variables and widget settings.
- [Persistence and recovery](https://github.com/jl1990/pi-scheduler/blob/main/docs/persistence.md) covers restarts, shared tasks and backups.

The npm package includes these guides in `docs/` for offline use.

[Contributing](https://github.com/jl1990/pi-scheduler/blob/main/CONTRIBUTING.md) · [MIT license](https://github.com/jl1990/pi-scheduler/blob/main/LICENSE.md)
