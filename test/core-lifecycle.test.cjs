"use strict";

process.env.TZ = "America/New_York";

const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../extensions/scheduler/scheduler-core.cjs");

const {
	MINUTE,
	markScheduledTaskCompleted,
	markScheduledTaskFailed,
	markScheduledTaskFired,
	markScheduledTaskRunning,
	recoverInterruptedTasks,
	shouldWakeForShellResult,
	updateScheduledTask,
} = core;

const { NOW, make, makeShell } = require("./helpers/core-fixtures.cjs");

// ---------------------------------------------------------------------------
// Run lifecycle
// ---------------------------------------------------------------------------

test("markScheduledTaskRunning is a no-op for disabled, terminal and expired tasks", () => {
	const disabled = [make({ enabled: false })];
	assert.equal(markScheduledTaskRunning(disabled, "task_a", NOW).status, "pending");
	const done = [make()];
	done[0].status = "fired";
	assert.equal(markScheduledTaskRunning(done, "task_a", NOW).status, "fired");
	const expired = [make({ expiresIn: "1m" })];
	assert.equal(markScheduledTaskRunning(expired, "task_a", new Date(NOW.getTime() + 2 * MINUTE)).status, "pending");
});

test("markScheduledTaskRunning generates an attempt id when no owner is supplied and records the owner's otherwise", () => {
	const plain = [make()];
	markScheduledTaskRunning(plain, "task_a", NOW);
	assert.ok(plain[0].runAttemptId);
	assert.equal(plain[0].runOwner, undefined);
	const owned = [make()];
	markScheduledTaskRunning(owned, "task_a", NOW, { runOwner: { attemptId: "att", sessionFile: "/s" } });
	assert.equal(owned[0].runAttemptId, "att");
	assert.deepEqual(owned[0].runOwner, { attemptId: "att", sessionFile: "/s", startedAt: NOW.toISOString(), executionRevision: null });
});

test("markScheduledTaskFired completes a task as a success regardless of the shell exit code", () => {
	const tasks = [makeShell()];
	markScheduledTaskRunning(tasks, "task_s", NOW);
	markScheduledTaskFired(tasks, "task_s", new Date(NOW.getTime() + 1000), { code: 7 });
	assert.equal(tasks[0].status, "fired");
	assert.equal(tasks[0].lastStatus, "success");
	assert.equal(tasks[0].history[0].outcome.status, "success");
});

test("markScheduledTaskFailed on a one-shot marks it failed and records the error message", () => {
	const tasks = [make()];
	markScheduledTaskRunning(tasks, "task_a", NOW);
	markScheduledTaskFailed(tasks, "task_a", new Date(NOW.getTime() + 1000), "plain string error");
	assert.equal(tasks[0].status, "failed");
	assert.equal(tasks[0].lastError, "plain string error");
	assert.equal(tasks[0].failedAt, new Date(NOW.getTime() + 1000).toISOString());
	assert.equal(tasks[0].history[0].wakeReason, "execution-error");
	const second = [make({}, "task_b")];
	markScheduledTaskRunning(second, "task_b", NOW);
	markScheduledTaskFailed(second, "task_b", NOW, new Error("boom"));
	assert.equal(second[0].lastError, "boom");
});

test("a failed recurring task is rescheduled; a run that fails after the schedule broke ends the task", () => {
	const tasks = [make({ type: "interval", whenText: "5m" })];
	markScheduledTaskRunning(tasks, "task_a", NOW);
	markScheduledTaskFailed(tasks, "task_a", NOW, "oops");
	assert.equal(tasks[0].status, "pending");
	assert.equal(tasks[0].enabled, true);
	assert.equal(tasks[0].nextRun, new Date(NOW.getTime() + 5 * MINUTE).toISOString());

	const broken = [make({ type: "interval", whenText: "5m" })];
	markScheduledTaskRunning(broken, "task_a", NOW);
	broken[0].schedule = "garbage";
	markScheduledTaskFailed(broken, "task_a", NOW, "oops");
	assert.equal(broken[0].status, "failed");
	assert.equal(broken[0].enabled, false);
	assert.equal(broken[0].nextRun, undefined);

	const brokenOk = [make({ type: "interval", whenText: "5m" })];
	markScheduledTaskRunning(brokenOk, "task_a", NOW);
	brokenOk[0].schedule = "garbage";
	markScheduledTaskCompleted(brokenOk, "task_a", NOW, undefined);
	assert.equal(brokenOk[0].status, "fired");
	assert.equal(brokenOk[0].enabled, false);
});

test("backoff growth is capped at its maximum and the next run uses the grown interval", () => {
	const tasks = [make({ type: "interval", whenText: "10m", backoff: { factor: 3, maxInterval: "20m" } })];
	markScheduledTaskRunning(tasks, "task_a", NOW);
	markScheduledTaskFailed(tasks, "task_a", NOW, "x");
	assert.equal(tasks[0].backoff.currentIntervalMs, 20 * MINUTE);
	assert.equal(tasks[0].nextRun, new Date(NOW.getTime() + 20 * MINUTE).toISOString());
	assert.equal(tasks[0].dueAt, tasks[0].nextRun);
});

test("a backoff state that would overflow the timer range ends the task instead of scheduling garbage", () => {
	const tasks = [make({ type: "interval", whenText: "10m", backoff: { factor: 2, maxInterval: "1h" } })];
	markScheduledTaskRunning(tasks, "task_a", NOW);
	tasks[0].backoff.maxIntervalMs = Number.POSITIVE_INFINITY;
	tasks[0].backoff.currentIntervalMs = Number.MAX_VALUE;
	markScheduledTaskCompleted(tasks, "task_a", NOW, undefined);
	assert.equal(tasks[0].enabled, false);
	assert.equal(tasks[0].status, "fired");
});

test("completion after the task's expiry expires it instead of rescheduling", () => {
	const tasks = [make({ type: "interval", whenText: "5m", expiresIn: "10m" })];
	markScheduledTaskRunning(tasks, "task_a", NOW);
	markScheduledTaskCompleted(tasks, "task_a", new Date(NOW.getTime() + 11 * MINUTE), undefined);
	assert.equal(tasks[0].status, "expired");
	assert.equal(tasks[0].enabled, false);
	assert.equal(tasks[0].nextRun, undefined);
});

test("reaching maxRuns ends a recurring task as fired; a disabled-during-run task stays pending and disabled", () => {
	const limited = [make({ type: "interval", whenText: "5m", maxRuns: 1 })];
	markScheduledTaskRunning(limited, "task_a", NOW);
	markScheduledTaskCompleted(limited, "task_a", NOW, undefined);
	assert.equal(limited[0].status, "fired");
	assert.equal(limited[0].enabled, false);

	const paused = [make({ type: "interval", whenText: "5m" })];
	markScheduledTaskRunning(paused, "task_a", NOW);
	paused[0].enabled = false;
	markScheduledTaskCompleted(paused, "task_a", NOW, undefined);
	assert.equal(paused[0].status, "pending");
	assert.equal(paused[0].enabled, false);
	assert.equal(paused[0].nextRun, undefined);
});

test("shell stopOn ends the task only when the matching outcome happens, and not for a superseded run", () => {
	const onSuccess = [makeShell({ type: "interval", whenText: "5m", stopOn: "success" })];
	markScheduledTaskRunning(onSuccess, "task_s", NOW);
	markScheduledTaskCompleted(onSuccess, "task_s", NOW, { code: 0 });
	assert.equal(onSuccess[0].status, "fired");
	assert.match(onSuccess[0].stopReason, /stopOn=success matched the successful shell result/);

	const onFailure = [makeShell({ type: "interval", whenText: "5m", stopOn: "failure" })];
	markScheduledTaskRunning(onFailure, "task_s", NOW);
	markScheduledTaskCompleted(onFailure, "task_s", NOW, { code: 1 });
	assert.equal(onFailure[0].status, "failed");
	assert.match(onFailure[0].stopReason, /stopOn=failure matched the failed shell result/);
	assert.equal(onFailure[0].failedAt, NOW.toISOString());

	const mismatch = [makeShell({ type: "interval", whenText: "5m", stopOn: "failure" })];
	markScheduledTaskRunning(mismatch, "task_s", NOW);
	markScheduledTaskCompleted(mismatch, "task_s", NOW, { code: 0 });
	assert.equal(mismatch[0].status, "pending");
	assert.equal(mismatch[0].enabled, true);

	const superseded = [makeShell({ type: "interval", whenText: "5m", stopOn: "failure" })];
	markScheduledTaskRunning(superseded, "task_s", NOW);
	markScheduledTaskFailed(superseded, "task_s", NOW, "x", { superseded: true });
	assert.equal(superseded[0].status, "pending");
	assert.equal(superseded[0].stopReason, undefined);
});

test("a killed shell command counts as a failure even with exit code 0; explicit ok overrides the exit code", () => {
	const tasks = [makeShell({ type: "interval", whenText: "5m", stopOn: "failure" })];
	markScheduledTaskRunning(tasks, "task_s", NOW);
	markScheduledTaskCompleted(tasks, "task_s", NOW, { code: 0, killed: true });
	assert.equal(tasks[0].lastStatus, "error");
	assert.equal(tasks[0].status, "failed");

	const overridden = [makeShell({ type: "interval", whenText: "5m" })];
	markScheduledTaskRunning(overridden, "task_s", NOW);
	markScheduledTaskCompleted(overridden, "task_s", NOW, { code: 1 }, { ok: true });
	assert.equal(overridden[0].lastStatus, "success");
	markScheduledTaskRunning(overridden, "task_s", NOW);
	markScheduledTaskCompleted(overridden, "task_s", NOW, { code: 0 }, { ok: false });
	assert.equal(overridden[0].lastStatus, "error");
});

test("a shell result carrying an explicit ok flag is trusted over the exit code and a missing code counts as success", () => {
	const tasks = [makeShell({ wakeOn: "failure" })];
	assert.equal(shouldWakeForShellResult(tasks[0], { ok: false, code: 0 }), true);
	assert.equal(shouldWakeForShellResult(tasks[0], { ok: true, code: 1 }), false);
	assert.equal(shouldWakeForShellResult(tasks[0], {}), false);
	assert.equal(shouldWakeForShellResult(tasks[0], undefined), false);
	assert.equal(shouldWakeForShellResult(tasks[0], { code: 0, killed: true }), true);
});

test("wake options and wake disposition passed at completion are recorded in the run history", () => {
	const tasks = [make()];
	markScheduledTaskRunning(tasks, "task_a", NOW);
	markScheduledTaskCompleted(tasks, "task_a", NOW, { text: "done" }, { wakeReason: "completed", wakeDisposition: "delivered" });
	assert.equal(tasks[0].history[0].wakeReason, "completed");
	assert.equal(tasks[0].history[0].wakeDisposition, "delivered");
	assert.deepEqual(tasks[0].result, { text: "done", wakeReason: "completed", wakeDisposition: "delivered" });
});

test("completing a run for a task cancelled mid-run records a cancelled attempt without changing the status", () => {
	const tasks = [make()];
	markScheduledTaskRunning(tasks, "task_a", NOW, { runOwner: { attemptId: "att" } });
	tasks[0].status = "cancelled";
	markScheduledTaskCompleted(tasks, "task_a", NOW, { ok: true });
	assert.equal(tasks[0].status, "cancelled");
	assert.equal(tasks[0].history[0].outcome.status, "cancelled");
	assert.equal(tasks[0].runOwner, undefined);
	assert.equal(tasks[0].runAttemptId, undefined);
	assert.equal(tasks[0].runCount, 0);

	const failed = [make()];
	markScheduledTaskRunning(failed, "task_a", NOW);
	failed[0].status = "cancelled";
	markScheduledTaskFailed(failed, "task_a", NOW, new Error("late"));
	assert.equal(failed[0].history[0].outcome.status, "cancelled");
	assert.equal(failed[0].history[0].outcome.error, "late");
	markScheduledTaskRunning(failed, "task_a", NOW);
	failed[0].status = "cancelled";
	failed[0].startedAt = NOW.toISOString();
	failed[0].runAttemptId = "other";
	markScheduledTaskFailed(failed, "task_a", NOW, "string failure");
	assert.equal(failed[0].history.at(-1).outcome.error, "string failure");
});

test("an attempt is recorded in history only once even if completion is reported twice", () => {
	const tasks = [make({ type: "interval", whenText: "5m" })];
	markScheduledTaskRunning(tasks, "task_a", NOW, { runOwner: { attemptId: "same" } });
	const snapshot = { ...tasks[0], runOwner: { ...tasks[0].runOwner } };
	markScheduledTaskCompleted(tasks, "task_a", NOW, undefined);
	Object.assign(tasks[0], { startedAt: snapshot.startedAt, runAttemptId: "same" });
	markScheduledTaskCompleted(tasks, "task_a", NOW, undefined);
	assert.equal(tasks[0].history.length, 1);
	assert.equal(tasks[0].runCount, 2);
});

test("a legacy running task without an attempt id is recorded under a derived legacy id", () => {
	const tasks = [make()];
	tasks[0].status = "running";
	tasks[0].startedAt = NOW.toISOString();
	markScheduledTaskCompleted(tasks, "task_a", new Date(NOW.getTime() + 500), undefined);
	assert.equal(tasks[0].history[0].attemptId, `legacy-${NOW.toISOString()}`);
	assert.equal(tasks[0].history[0].durationMs, 500);
	const never = [make()];
	markScheduledTaskCompleted(never, "task_a", NOW, undefined);
	assert.equal(never[0].history, undefined, "a run that never started has no history entry");
});

// ---------------------------------------------------------------------------
// Interrupted-run recovery
// ---------------------------------------------------------------------------

test("recovery leaves attempts alone while their owner is still active", () => {
	const tasks = [make()];
	markScheduledTaskRunning(tasks, "task_a", NOW, { runOwner: { attemptId: "att", pid: 1 } });
	assert.deepEqual(recoverInterruptedTasks(tasks, NOW, { isOwnerActive: (owner) => owner.pid === 1 }), []);
	assert.equal(tasks[0].status, "running");
	assert.equal(recoverInterruptedTasks(tasks, NOW).length, 1);
});

test("recovering a disabled running task keeps it disabled, pending, and records an interrupted attempt", () => {
	const tasks = [make({ type: "interval", whenText: "5m" })];
	markScheduledTaskRunning(tasks, "task_a", NOW, { runOwner: { attemptId: "att", sessionFile: "/s" } });
	tasks[0].enabled = false;
	recoverInterruptedTasks(tasks, new Date(NOW.getTime() + 1000));
	assert.equal(tasks[0].status, "pending");
	assert.equal(tasks[0].enabled, false);
	assert.equal(tasks[0].lastStatus, "error");
	assert.match(tasks[0].lastError, /interrupted before completion/);
	assert.equal(tasks[0].history[0].outcome.status, "interrupted");
	assert.equal(tasks[0].history[0].ownerSessionFile, "/s");
	assert.equal(tasks[0].runOwner, undefined);
});

test("recovering a cancelled task with a leftover claim records a cancelled attempt and keeps it cancelled", () => {
	const tasks = [make()];
	markScheduledTaskRunning(tasks, "task_a", NOW, { runOwner: { attemptId: "att" } });
	tasks[0].status = "cancelled";
	tasks[0].enabled = false;
	assert.equal(recoverInterruptedTasks(tasks, NOW).length, 1);
	assert.equal(tasks[0].status, "cancelled");
	assert.equal(tasks[0].history[0].outcome.status, "cancelled");
	assert.equal(tasks[0].runOwner, undefined);
});

test("recovery closes a stop-requested attempt as cancelled and returns the task to pending", () => {
	const tasks = [makeShell({ type: "interval", whenText: "5m" })];
	markScheduledTaskRunning(tasks, "task_s", NOW, { runOwner: { attemptId: "att" } });
	tasks[0].runOwner.stopRequested = true;
	tasks[0].lastStatus = "running";
	recoverInterruptedTasks(tasks, NOW);
	assert.equal(tasks[0].status, "pending");
	assert.equal(tasks[0].lastStatus, undefined);
	assert.equal(tasks[0].history[0].outcome.status, "cancelled");
	assert.equal(tasks[0].runCount, 0);
});

test("completing a stop-requested attempt discards its result and records it as cancelled", () => {
	const tasks = [makeShell({ type: "interval", whenText: "5m" })];
	markScheduledTaskRunning(tasks, "task_s", NOW, { runOwner: { attemptId: "att" } });
	tasks[0].runOwner.stopRequested = true;
	markScheduledTaskCompleted(tasks, "task_s", NOW, { code: 0, killed: true });
	assert.equal(tasks[0].status, "pending");
	assert.equal(tasks[0].runCount, 0);
	assert.equal(tasks[0].history[0].outcome.status, "cancelled");
	assert.equal(tasks[0].history[0].outcome.killed, true);
	markScheduledTaskRunning(tasks, "task_s", NOW, { runOwner: { attemptId: "att2" } });
	tasks[0].runOwner.stopRequested = true;
	markScheduledTaskFailed(tasks, "task_s", NOW, "x");
	assert.equal(tasks[0].history.at(-1).outcome.status, "cancelled");
});

test("an interrupted one-shot shell run owned by a session leaves a pending wake notice; others do not", () => {
	const owned = [makeShell()];
	markScheduledTaskRunning(owned, "task_s", NOW, { runOwner: { attemptId: "att", sessionFile: "/s.jsonl" } });
	recoverInterruptedTasks(owned, NOW);
	assert.equal(owned[0].status, "failed");
	assert.equal(owned[0].result.wakeDisposition, "pending");
	assert.equal(owned[0].history[0].wakeDisposition, "pending");

	const unowned = [makeShell({}, "task_u")];
	markScheduledTaskRunning(unowned, "task_u", NOW, { runOwner: { attemptId: "att" } });
	recoverInterruptedTasks(unowned, NOW);
	assert.equal(unowned[0].result.wakeDisposition, "not-requested");
});

test("an interrupted run whose command was edited meanwhile is marked superseded and does not trip stopOn", () => {
	const tasks = [makeShell({ type: "interval", whenText: "5m", stopOn: "failure" })];
	markScheduledTaskRunning(tasks, "task_s", NOW, { runOwner: { attemptId: "att", sessionFile: "/s" } });
	updateScheduledTask(tasks, "task_s", { command: "echo changed" }, NOW);
	recoverInterruptedTasks(tasks, NOW);
	assert.equal(tasks[0].result.superseded, true);
	assert.equal(tasks[0].status, "pending");
	assert.equal(tasks[0].stopReason, undefined);
});

test("hasUnfinishedAttempt covers running, stop-requested and cancelled-with-claim tasks only", () => {
	assert.equal(core.hasUnfinishedAttempt({ status: "running" }), true);
	assert.equal(core.hasUnfinishedAttempt({ status: "pending", runOwner: { stopRequested: true } }), true);
	assert.equal(core.hasUnfinishedAttempt({ status: "cancelled", runOwner: { attemptId: "a" } }), true);
	assert.equal(core.hasUnfinishedAttempt({ status: "cancelled" }), false);
	assert.equal(core.hasUnfinishedAttempt({ status: "pending" }), false);
});
