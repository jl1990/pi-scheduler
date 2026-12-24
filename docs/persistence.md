# Persistence and recovery

Pi stores tasks in `~/.pi/agent/state/scheduler/tasks.json` by default. The file can include prompts and shell output. The scheduler writes it with read access restricted to your user. Protect backups the same way.

Pi processes sharing a state file use atomic transactions to claim work and refresh state every five seconds. See [configuration](configuration.md) to change the path or catch-up limits.

## Missed runs

| Schedule | After a restart or sleep |
| --- | --- |
| Once or interval | Overdue tasks can run at startup or within a few seconds of waking. |
| Cron | Pi considers the most recent missed occurrence per task, newest first. The default budget is five tasks within a 24-hour window. |

The cron budget covers the whole session, including later refreshes. A reload starts a new budget. A recurring cron task over budget waits for its next occurrence. A task with no future occurrence can stay pending for a later session. It fails once the missed occurrence falls outside the window or catch-up is disabled.

## Wakes while Pi is busy

The scheduler holds a wake until the current turn settles and Pi becomes idle. It keeps wakes outside Pi’s editable queue, so pressing Esc or editing queued drafts with Alt+Up cannot discard them or put them in the editor.

Wakes and due prompts also wait during launch and while Pi prepares your input, with a 30-second limit for input preparation. When possible, a prompt that cannot start yet stays unclaimed for a later session. If its deadline or cron window is about to close, the scheduler can claim it and hold its wake instead.

For saved sessions, the completed run and pending wake are written together. The saved payload can include shell output and survives independently of the ten-entry history. Sessions without a file keep held wakes only in memory.

| Event | What happens to held wakes |
| --- | --- |
| `/reload` | The replacement instance recovers saved wakes, including follow-ups from commands running during reload. |
| Quit or session switch | The scheduler normally marks held wakes `session-suppressed`. If it cannot save that change, a wake may arrive when the session resumes. |
| Print or JSON mode | Follow-ups wait for the saved session to reopen in a mode that can start a turn. |
| Crash | Only the session that ran the task can recover its pending wake, including for shared tasks. Recovery sends the notification without repeating the command. |

If Pi accepts a wake and crashes before the acknowledgement is saved, the wake may arrive twice. See [delivery states](wake-policies.md) for the distinction between an unsaved acknowledgement and a recorded `dispatching` status.

### Ownership and retention

Pi uses process and scheduler instance IDs to identify owners. A restarted Pi can recover work even if it receives the same process ID. Linux can detect when an unrelated program takes over a dead owner’s ID. On other systems or across containers, the task or wake can appear owned until that program exits.

At startup and refresh, the scheduler expires saved wakes older than seven days unless an instance in the same process still holds them. Another process with an in-memory copy can still deliver it. Older records without a creation date get seven days from migration.

## Interrupted commands

When Pi loses a running attempt, the command may already have had side effects. An interruption gives no reliable exit code. Pi records the interruption and reschedules recurring tasks. A one-shot task fails unless you rescheduled it while it ran.

For an interrupted one-shot shell command that will not run again, the original saved session receives the notice, even when another instance recovers the task.

- `failure` and `always` request a turn using `failurePrompt`, then `followUpPrompt`, then the default instruction.
- `never`, `success` and `change` produce a session message without a turn.
- Without an identifiable owner, Pi sends no notice.

The scheduler records the dispatch before sending an interrupted-run notice. If Pi exits during dispatch, the scheduler avoids replaying an uncertain delivery.

## Restore a backup safely

**Restoring old state can replay completed work.** Check the backup for commands with side effects before restoring it.

A running shell command holds a lock beside the state file and additional guards where writable in the system temporary directory, the state directory’s parent and your home directory. These guards help prevent duplicate commands when you replace the file or its directory. For symbolic links, Pi also tries to lock beside the link.

Before switching a link, ensure all instances share a writable lock location outside the tree being replaced. If Pi cannot check or create the required locks, the task stays pending and the error identifies the directory. Restore access or start all instances with a shared, accessible `TMPDIR`.

Losing the state lock fails the transaction. Pi keeps running. Failed claims wait for a successful refresh before retrying. If Pi cannot save an attempt’s outcome, it can recover the attempt as interrupted when storage returns.
