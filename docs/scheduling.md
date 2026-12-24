# Scheduling tasks

## Create a task in Pi

```text
/schedule [notify|prompt|shell|message] [once|interval|every|cron] <schedule> :: <payload>
```

Omitting the action and schedule type creates a one-time notification. `/remind` is shorthand for `/schedule notify`.

```text
/remind 20m take a break
/schedule prompt tomorrow at 9am :: Summarize the open pull requests.
/schedule shell every 15m :: git status --short
/schedule notify cron 0 0 9 * * 1-5 :: Check the deployment dashboard
```

The last two tasks repeat until stopped. Use `/schedules` to find their IDs and `/schedule-cancel <id>` to cancel them.

| Action | Field in `schedule_task` | Effect |
| --- | --- | --- |
| `notify` | `message` | Show a reminder in the UI and record it in the session. |
| `prompt` | `prompt` | Start an agent turn with instructions. |
| `shell` | `command` | Run a command with Bash. Use [wake policies](wake-policies.md) to decide when Pi should investigate. |
| `message` | `message` | Add a custom message and start a turn by default. Set `triggerTurn` to `false` in the tool to record it without a turn. |

## Write an unambiguous schedule

- **Once** accepts a delay (`5m`), a local time (`tomorrow at 9am`) or an ISO date and time. A date alone means local midnight. Use a valid future date. Phrases such as “end of March 2027” and impossible dates such as February 30 are rejected.
- **Interval** accepts a duration such as `30s`, `5m` or `1h`. In a slash command, `every` is an alias for `interval`.
- **Cron** uses Croner. Prefer six fields starting with seconds. `0 0 9 * * 1-5` means 09:00 on weekdays. Malformed tokens such as `3*` and `SUN6` are rejected. See [missed runs](persistence.md) for catch-up rules.

Always use `::` for cron. For other schedules, Pi can infer the longest valid time prefix from up to ten tokens, leaving the rest as the payload. This can be ambiguous. For example, `10:00 CET call` may be rejected, while `10:00 tomorrow call` can treat “tomorrow” as part of the message. Put the complete time before `::`. Payloads retain internal spaces and line breaks. Leading and trailing whitespace is trimmed.

## Choose a scope

| `scope` | Which session can run the task? |
| --- | --- |
| `session` (default) | Only the creating session. It must have a session file. |
| `cwd` | Any session in the project directory where the task was created, even if the command has a different working directory. |
| `global` | Any eligible session sharing the state file. |

For a shared task, the instance that claims the run receives its follow-up. Choose `session` if the answer belongs in a particular conversation. Print and JSON sessions leave shared tasks for other instances. See [Pi modes](configuration.md).

## Bound a polling loop

Use the `schedule_task` tool for options beyond the slash command syntax. This example polls a health endpoint less frequently over time and stops on the first successful response.

```json
{
  "action": "shell",
  "type": "interval",
  "schedule": "30s",
  "command": "curl -fsS http://localhost:3000/health",
  "wakeOn": "success",
  "successPrompt": "The service is ready. Run the smoke tests.",
  "stopOn": "success",
  "backoff": { "factor": 2, "maxInterval": "5m" },
  "maxRuns": 12,
  "expiresIn": "1h",
  "timeoutMs": 10000
}
```

- `timeoutMs` limits each shell execution. The default is five minutes. The tool accepts 1,000 to 2,147,483,647 milliseconds.
- `maxRuns` limits the number of attempts. Raise the limit before re-enabling a task that has exhausted it. Loading a task mistakenly enabled in 0.11.1 with no runs left disables it again.
- `expiresIn` sets a persistent deadline for new starts. An in-flight command finishes with its usual wake policy. Expiry is silent. Renew an expired task with a new duration or clear the deadline with `expiresIn: null` to resume it.
- `stopOn` stops recurring shell work on `success` or `failure`. The default is `never`. Nonzero exits, timeouts and killed commands count as failures. An interrupted run consumes an attempt but has no known result for `stopOn`.
- `backoff` increases the interval after each result, up to the cap. The delay survives restarts. Changing the schedule or backoff, or explicitly enabling the task, resets the delay. Set `backoff: null` to restore a fixed interval or before switching to another schedule type.

## Change or stop a task

Use `list_scheduled_tasks` with `includeHistory: true` and an optional `id` to inspect recent attempts. Use `manage_scheduled_task` to update, enable, disable, remove or clean up tasks. Use `cancel_scheduled_task` to cancel. A unique ID prefix works in both tools and commands.

Cancelling, disabling or removing a running shell task requests a stop, including after a reload or session switch. Another process sees the request on its next refresh. When the stop is recorded before completion, Pi suppresses the result and follow-up. A retained cancelled attempt does not consume `maxRuns`. Re-enabling permits future runs without revoking an earlier stop request.

Pi signals the direct shell process. Subprocesses may keep running, and stopping a command cannot undo its side effects.
