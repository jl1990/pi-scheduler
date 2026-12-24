"use strict";

process.env.TZ = "America/New_York";

const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../extensions/scheduler/scheduler-core.cjs");

const {
	HOUR,
	MINUTE,
	cancelScheduledTask,
	createScheduledTask,
	disableScheduledTask,
	enableScheduledTask,
	findTask,
	markScheduledTaskCompleted,
	markScheduledTaskFailed,
	markScheduledTaskFired,
	markScheduledTaskRunning,
	updateScheduledTask,
} = core;

const { NOW, make, makeShell } = require("./helpers/core-fixtures.cjs");

// ---------------------------------------------------------------------------
// findTask and task operations
// ---------------------------------------------------------------------------

test("findTask prefers an exact id over a prefix, and reports every ambiguous match", () => {
	const tasks = [{ id: "task_ab" }, { id: "task_abc" }, { id: "task_abd" }];
	assert.equal(findTask(tasks, "task_ab").id, "task_ab");
	assert.equal(findTask(tasks, " task_ab ").id, "task_ab", "surrounding whitespace is ignored");
	assert.throws(() => findTask(tasks, "task_a"), /prefix is ambiguous: task_a \(matches task_ab, task_abc, task_abd\)/);
	assert.equal(findTask(tasks, "task_abc").id, "task_abc");
	assert.equal(findTask(tasks, "nothing"), undefined);
	assert.throws(() => findTask(tasks, ""), /id or prefix is required/);
});

test("every operation reports an unknown task id the same way", () => {
	const tasks = [make()];
	for (const op of [cancelScheduledTask, disableScheduledTask, enableScheduledTask, markScheduledTaskRunning, markScheduledTaskCompleted, markScheduledTaskFired, markScheduledTaskFailed]) {
		assert.throws(() => op(tasks, "nope", NOW), /Scheduled task not found: nope/, op.name);
	}
	assert.throws(() => updateScheduledTask(tasks, "nope", {}, NOW), /Scheduled task not found: nope/);
});

test("cancelling twice is an error and a cancelled one-shot cannot be cancelled again", () => {
	const tasks = [make()];
	cancelScheduledTask(tasks, "task_a", NOW);
	assert.equal(tasks[0].status, "cancelled");
	assert.equal(tasks[0].enabled, false);
	assert.equal(tasks[0].cancelledAt, NOW.toISOString());
	assert.throws(() => cancelScheduledTask(tasks, "task_a", NOW), /already cancelled/);
});

test("disable and cancel on a running shell task request a stop on that exact claim", () => {
	const disabled = [makeShell()];
	markScheduledTaskRunning(disabled, "task_s", NOW, { runOwner: { attemptId: "att-1" } });
	disableScheduledTask(disabled, "task_s", NOW);
	assert.equal(disabled[0].runOwner.stopRequested, true);
	assert.equal(disabled[0].disabledAt, NOW.toISOString());

	const cancelled = [makeShell()];
	markScheduledTaskRunning(cancelled, "task_s", NOW, { runOwner: { attemptId: "att-2" } });
	cancelScheduledTask(cancelled, "task_s", NOW);
	assert.equal(cancelled[0].runOwner.stopRequested, true);

	const notify = [make()];
	markScheduledTaskRunning(notify, "task_a", NOW, { runOwner: { attemptId: "att-3" } });
	disableScheduledTask(notify, "task_a", NOW);
	assert.equal(notify[0].runOwner.stopRequested, undefined);
});

test("enabling an expired task is refused until expiresIn is renewed", () => {
	const past = new Date(NOW.getTime() - 1000).toISOString();
	const tasks = [make({ expiresIn: "1h" })];
	tasks[0].status = "expired";
	assert.throws(() => enableScheduledTask(tasks, "task_a", NOW), /is expired; renew expiresIn before enabling/);
	tasks[0].status = "pending";
	tasks[0].expiresAt = past;
	assert.throws(() => enableScheduledTask(tasks, "task_a", NOW), /is expired; renew expiresIn before enabling/);
});

test("enabling revives cancelled, failed and fired tasks with a fresh next run and clears stopReason", () => {
	for (const status of ["cancelled", "failed", "fired"]) {
		const tasks = [make()];
		tasks[0].status = status;
		tasks[0].enabled = false;
		tasks[0].stopReason = "because";
		tasks[0].nextRun = undefined;
		enableScheduledTask(tasks, "task_a", NOW);
		assert.equal(tasks[0].status, "pending", status);
		assert.equal(tasks[0].enabled, true);
		assert.equal(tasks[0].stopReason, undefined);
		assert.equal(tasks[0].nextRun, new Date(NOW.getTime() + 10 * MINUTE).toISOString());
	}
});

test("enabling an interval task resets backoff to the base interval; an invalid saved backoff blocks enabling", () => {
	const tasks = [make({ type: "interval", whenText: "5m", backoff: { factor: 2, maxInterval: "1h" } })];
	tasks[0].backoff.currentIntervalMs = 40 * MINUTE;
	tasks[0].enabled = false;
	enableScheduledTask(tasks, "task_a", NOW);
	assert.equal(tasks[0].backoff.currentIntervalMs, 5 * MINUTE);
	assert.equal(tasks[0].intervalMs, 5 * MINUTE);
	tasks[0].backoff.factor = 1;
	assert.throws(() => enableScheduledTask(tasks, "task_a", NOW), /backoff.factor/);
});

test("removeScheduledTask removes exactly the matched task", () => {
	const tasks = [make({}, "task_a"), make({}, "task_b")];
	const removed = core.removeScheduledTask(tasks, "task_b");
	assert.equal(removed.id, "task_b");
	assert.deepEqual(tasks.map((t) => t.id), ["task_a"]);
	assert.throws(() => core.removeScheduledTask(tasks, "task_b"), /not found/);
});

// ---------------------------------------------------------------------------
// updateScheduledTask
// ---------------------------------------------------------------------------

test("update rejects stopOn on non-shell tasks and bad backoff shapes", () => {
	const tasks = [make()];
	assert.throws(() => updateScheduledTask(tasks, "task_a", { stopOn: "success" }, NOW), /stopOn is only supported for shell/);
	const intervals = [make({ type: "interval", whenText: "5m" })];
	assert.throws(() => updateScheduledTask(intervals, "task_a", { backoff: "fast" }, NOW), /backoff must be an object/);
});

test("update can install and then clear backoff on an interval task", () => {
	const tasks = [make({ type: "interval", whenText: "5m" })];
	updateScheduledTask(tasks, "task_a", { backoff: { factor: 3, maxInterval: "2h" } }, NOW);
	assert.deepEqual(tasks[0].backoff, { factor: 3, maxIntervalMs: 2 * HOUR, currentIntervalMs: 5 * MINUTE });
	updateScheduledTask(tasks, "task_a", { backoff: null }, NOW);
	assert.equal("backoff" in tasks[0], false);
});

test("renewing expiry revives an expired task; null clears expiry; enabled=false keeps it disabled", () => {
	const tasks = [make({ expiresIn: "1h" })];
	tasks[0].status = "expired";
	tasks[0].enabled = false;
	tasks[0].expiredAt = NOW.toISOString();
	updateScheduledTask(tasks, "task_a", { expiresIn: "2h" }, NOW);
	assert.equal(tasks[0].status, "pending");
	assert.equal(tasks[0].enabled, true);
	assert.equal(tasks[0].expiredAt, undefined);
	assert.equal(tasks[0].expiresAt, new Date(NOW.getTime() + 2 * HOUR).toISOString());

	updateScheduledTask(tasks, "task_a", { expiresIn: null }, NOW);
	assert.equal("expiresAt" in tasks[0], false);

	tasks[0].status = "expired";
	updateScheduledTask(tasks, "task_a", { expiresIn: "1h", enabled: false }, NOW);
	assert.equal(tasks[0].status, "pending");
	assert.equal(tasks[0].enabled, false);
});

test("update refuses to enable an expired task without a renewal", () => {
	const tasks = [make({ expiresIn: "1h" })];
	tasks[0].expiresAt = new Date(NOW.getTime() - 1).toISOString();
	assert.throws(() => updateScheduledTask(tasks, "task_a", { enabled: true }, NOW), /is expired; renew expiresIn before enabling/);
	tasks[0].expiresAt = undefined;
	tasks[0].status = "expired";
	assert.throws(() => updateScheduledTask(tasks, "task_a", { enabled: true }, NOW), /is expired; renew expiresIn before enabling/);
});

test("enabling via update revives a failed or cancelled task and clears its stop reason", () => {
	for (const status of ["cancelled", "failed", "fired"]) {
		const tasks = [make()];
		Object.assign(tasks[0], { status, enabled: false, stopReason: "r", nextRun: undefined });
		updateScheduledTask(tasks, "task_a", { enabled: true }, NOW);
		assert.equal(tasks[0].status, "pending", status);
		assert.equal(tasks[0].stopReason, undefined);
		assert.ok(tasks[0].nextRun);
	}
});

test("disabling a running shell task via update requests a stop", () => {
	const tasks = [makeShell()];
	markScheduledTaskRunning(tasks, "task_s", NOW, { runOwner: { attemptId: "a" } });
	updateScheduledTask(tasks, "task_s", { enabled: false }, NOW);
	assert.equal(tasks[0].runOwner.stopRequested, true);
	assert.equal(tasks[0].enabled, false);
});

test("changing the action or type bumps the execution revision so in-flight attempts are superseded", () => {
	const tasks = [makeShell()];
	const before = tasks[0].executionRevision;
	updateScheduledTask(tasks, "task_s", { action: "prompt", prompt: "look" }, NOW);
	assert.equal(tasks[0].action, "prompt");
	assert.notEqual(tasks[0].executionRevision, before);
	assert.equal("stopOn" in tasks[0], false, "non-shell tasks never keep stopOn");
	updateScheduledTask(tasks, "task_s", { scope: "global", type: "once", schedule: "20m" }, NOW);
	assert.equal(tasks[0].scope, "global");
});

test("descriptive field updates are trimmed", () => {
	const tasks = [make()];
	updateScheduledTask(tasks, "task_a", { name: " n ", title: " t ", description: " d  x ", message: " m ", prompt: " p ", maxRuns: 3 }, NOW);
	assert.deepEqual([tasks[0].name, tasks[0].title, tasks[0].description, tasks[0].message, tasks[0].prompt, tasks[0].maxRuns], ["n", "t", "d x", "m", "p", 3]);
	assert.throws(() => updateScheduledTask(tasks, "task_a", { maxRuns: 0 }, NOW), /maxRuns must be a positive integer/);
});

test("changing cwd resets change-detection state; setting the same cwd does not", () => {
	const tasks = [makeShell({ cwd: "/a", wakeOn: "change" })];
	tasks[0].lastResultFingerprint = "f".repeat(64);
	tasks[0].wakeOnChangeKey = "k";
	updateScheduledTask(tasks, "task_s", { cwd: "/a" }, NOW);
	assert.equal(tasks[0].lastResultFingerprint, "f".repeat(64));
	const revision = tasks[0].executionRevision;
	updateScheduledTask(tasks, "task_s", { cwd: "/b" }, NOW);
	assert.equal(tasks[0].cwd, "/b");
	assert.equal(tasks[0].lastResultFingerprint, undefined);
	assert.equal(tasks[0].wakeOnChangeKey, undefined);
	assert.ok(tasks[0].wakeOnChangeRevision);
	assert.notEqual(tasks[0].executionRevision, revision);
});

test("sessionFile can be re-pointed or detached with null", () => {
	const tasks = [make({ sessionFile: "/s1" })];
	updateScheduledTask(tasks, "task_a", { sessionFile: "/s2" }, NOW);
	assert.equal(tasks[0].sessionFile, "/s2");
	updateScheduledTask(tasks, "task_a", { sessionFile: null }, NOW);
	assert.equal("sessionFile" in tasks[0], false);
});

test("shell prompt updates: blank clears, wakeOn validation, entering 'change' resets fingerprints, stopOn resets stopReason", () => {
	const tasks = [makeShell({ followUpPrompt: "f", successPrompt: "s", failurePrompt: "x", timeoutMs: 1000 })];
	updateScheduledTask(tasks, "task_s", { followUpPrompt: "  ", successPrompt: " ok ", failurePrompt: "", timeoutMs: 2000 }, NOW);
	assert.equal(tasks[0].followUpPrompt, undefined);
	assert.equal(tasks[0].successPrompt, "ok");
	assert.equal(tasks[0].failurePrompt, undefined);
	assert.equal(tasks[0].timeoutMs, 2000);
	assert.throws(() => updateScheduledTask(tasks, "task_s", { timeoutMs: -1 }, NOW), /timeoutMs must be a positive number/);
	assert.throws(() => updateScheduledTask(tasks, "task_s", { wakeOn: "bogus" }, NOW), /Invalid wakeOn value/);

	tasks[0].lastResultFingerprint = "f".repeat(64);
	tasks[0].wakeOnChangeKey = "k";
	updateScheduledTask(tasks, "task_s", { wakeOn: "change" }, NOW);
	assert.equal(tasks[0].wakeOn, "change");
	assert.equal(tasks[0].lastResultFingerprint, undefined);
	assert.equal(tasks[0].wakeOnChangeKey, undefined);
	const revision = tasks[0].wakeOnChangeRevision;
	updateScheduledTask(tasks, "task_s", { wakeOn: "change" }, NOW);
	assert.equal(tasks[0].wakeOnChangeRevision, revision, "staying on change must not reset the baseline");

	tasks[0].stopReason = "old";
	updateScheduledTask(tasks, "task_s", { stopOn: "failure" }, NOW);
	assert.equal(tasks[0].stopOn, "failure");
	assert.equal(tasks[0].stopReason, undefined);
	assert.throws(() => updateScheduledTask(tasks, "task_s", { stopOn: "bogus" }, NOW), /Invalid stopOn value/);
});

test("command updates reset change detection only when the command text changes", () => {
	const tasks = [makeShell({ wakeOn: "change" })];
	tasks[0].lastResultFingerprint = "f".repeat(64);
	updateScheduledTask(tasks, "task_s", { command: "  echo hi " }, NOW);
	assert.equal(tasks[0].lastResultFingerprint, "f".repeat(64));
	updateScheduledTask(tasks, "task_s", { command: "echo bye" }, NOW);
	assert.equal(tasks[0].command, "echo bye");
	assert.equal(tasks[0].lastResultFingerprint, undefined);
});

test("triggerTurn update is coerced to a boolean", () => {
	const tasks = [createScheduledTask({ action: "message", whenText: "5m", message: "m" }, NOW, () => "task_m")];
	updateScheduledTask(tasks, "task_m", { triggerTurn: 1 }, NOW);
	assert.equal(tasks[0].triggerTurn, true);
});

test("a schedule update recomputes next run, drops a stale interval and keeps a disabled task without next run", () => {
	const tasks = [make({ type: "interval", whenText: "5m" })];
	updateScheduledTask(tasks, "task_a", { type: "once", schedule: "30m" }, NOW);
	assert.equal(tasks[0].type, "once");
	assert.equal("intervalMs" in tasks[0], false);
	assert.equal(tasks[0].nextRun, new Date(NOW.getTime() + 30 * MINUTE).toISOString());
	updateScheduledTask(tasks, "task_a", { enabled: false, when: "45m" }, NOW);
	assert.equal(tasks[0].nextRun, undefined);
	assert.equal(tasks[0].dueAt, new Date(NOW.getTime() + 45 * MINUTE).toISOString());
	assert.equal(tasks[0].whenText, "45m");
});

test("an update that leaves an enabled pending task without a next run restores one", () => {
	const tasks = [make()];
	tasks[0].nextRun = undefined;
	updateScheduledTask(tasks, "task_a", { name: "x" }, NOW);
	assert.equal(tasks[0].nextRun, new Date(NOW.getTime() + 10 * MINUTE).toISOString());
});
