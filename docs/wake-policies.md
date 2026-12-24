# Wake policies

A wake asks Pi to start a turn with a scheduled result. Shell commands run independently of the model, so a polling task can collect results without using an agent turn for each run.

## Choose a trigger

| Goal | `wakeOn` | Behavior |
| --- | --- | --- |
| Investigate a broken build | `failure` | Wake on a nonzero exit, timeout or killed command. |
| Continue when a service is ready | `success` | Wake on exit code zero unless killed. |
| Review each result | `always` | Wake after each result. |
| Collect results for later | `never` | Record results without waking. |
| Watch a changing report | `change` | Compare each result with the previous one. |

For CI polling, check what the polling command returns. A program that prints “pipeline failed” and exits zero looks successful to Pi. Map pipeline states to exit codes in your command or wrapper. There is no separate pending exit status.

### Give the agent instructions

Pi checks `wakeOn` first. On a match, it chooses `successPrompt` or `failurePrompt` for that outcome, then `followUpPrompt`, then a default instruction to review the result.

When creating a task, supplying a follow-up prompt without a policy selects `always`. Otherwise the default is `never`. Adding a prompt to an existing task keeps its policy. Update `wakeOn` as well if you want to enable wakes.

### Watch for changes

The first run sets the baseline without waking. Pi compares a SHA-256 fingerprint of the complete stdout, stderr, exit code and killed flag before output truncation or terminal cleanup. Identical results stay quiet. Avoid timestamps in output unless every timestamp change should trigger a wake.

Changing the command or working directory, or switching to `change`, resets the baseline. If the first run matches `stopOn`, polling can stop silently. Use `success` or `failure` if the stopping result must wake Pi.

## Control notices with `quiet`

Recurring shell tasks run quietly by default unless `wakeOn` is `always`. One-shot tasks show start and completion notices by default.

| Setting | What appears |
| --- | --- |
| `quiet: true` | Hide start notifications and non-waking completion messages. |
| `quiet: false` | Restore those notices. |
| `quiet: null` on update | Return to the default for this task. |

Quiet runs still update the widget and history. Wakes still reach the agent. For quiet results that do not wake Pi, the UI reports the first failure and transitions between failing and passing. Failure is informational when waiting for success, and a warning otherwise. These notices stay out of the conversation.

Pi removes terminal control sequences from shell output before storing, displaying or forwarding it. Output can still contain sensitive text.

## Interpret `/schedules history`

Each task retains its ten most recent attempts, including timestamps, duration, outcome and wake status. Delivery and command success are independent.

| Wake status | Meaning |
| --- | --- |
| `pending` | Waiting for the session to become idle, reload or reopen. |
| `dispatching` | Pi received the send request. The scheduler has no confirmation yet that the turn started. |
| `delivered` | Pi started the turn. This does not guarantee a model response. |
| `failed` | Sending raised an immediate error. The scheduler records the error without retrying. An immediate failure of a directly sent prompt or message fails the run itself. |
| `session-suppressed` | The session ended or changed before delivery. |
| `expired` | The saved wake exceeded its retention period. The task itself may still be active. |
| `notified` | An interrupted command was reported without starting another turn. |

A wake stuck at `dispatching` may indicate Pi rejected the turn without telling the extension. Retrying could duplicate the turn, so the scheduler leaves it alone. Through version 0.11.1, `delivered` only meant that the scheduler sent the wake.

See [persistence and recovery](persistence.md) for what happens after a crash, session switch or reload.
