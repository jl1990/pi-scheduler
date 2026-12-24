"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../extensions/scheduler/scheduler-core.cjs");

const now = new Date("2026-07-05T12:00:00Z");
function makeTask(overrides = {}) {
	return core.createScheduledTask({ action: "shell", command: "echo old", schedule: "5m", ...overrides }, now, () => "task_edit");
}

test("edits preserve the task reference and summarize only the active payload", () => {
	const task = makeTask();
	const updated = core.updateScheduledTask([task], task.id, { action: "prompt", prompt: "new prompt" }, now);
	assert.equal(updated, task);
	assert.equal(core.taskSummary(task), "new prompt");
	core.updateScheduledTask([task], task.id, { action: "message", message: "new text" }, now);
	assert.equal(core.taskSummary(core.normalizeTask(task, now)), "new text");
});

test("rejecting an edit leaves a running task and its claim untouched", () => {
	const task = makeTask();
	core.markScheduledTaskRunning([task], task.id, now, { runOwner: { attemptId: "attempt" } });
	const original = structuredClone(task);
	assert.throws(() => core.updateScheduledTask([task], task.id, {
		enabled: false, name: "uncommitted", cwd: "/tmp", wakeOn: "invalid",
	}, now), /Invalid wakeOn/);
	assert.deepEqual(task, original);
});

test("a failed enable leaves the original terminal state intact", () => {
	const task = makeTask({ schedule: "2026-07-06T12:00:00Z" });
	core.cancelScheduledTask([task], task.id, now);
	const original = structuredClone(task);
	assert.throws(() => core.enableScheduledTask([task], task.id, new Date("2026-07-07T12:00:00Z")), /past|future/);
	assert.deepEqual(task, original);
});

test("updates can re-enable legacy one-shots with only whenText", () => {
	const task = makeTask({ enabled: false });
	delete task.schedule;
	core.updateScheduledTask([task], task.id, { enabled: true }, now);
	assert.equal(task.nextRun, "2026-07-05T12:05:00.000Z");
});

test("a successful disable still signals the existing run owner", () => {
	const task = makeTask();
	core.markScheduledTaskRunning([task], task.id, now, { runOwner: { attemptId: "attempt" } });
	const owner = task.runOwner;
	assert.throws(() => core.updateScheduledTask([task], task.id, { enabled: false, scope: "invalid" }, now), /Invalid scheduled task scope/);
	assert.equal(owner.stopRequested, undefined);
	core.updateScheduledTask([task], task.id, { enabled: false }, now);
	assert.equal(owner.stopRequested, true);
});

test("creation and edits normalize schedule aliases through the same validator", () => {
	const task = makeTask({ type: " INTERVAL ", schedule: "  5   minutes " });
	assert.equal(task.type, "interval");
	assert.equal(task.schedule, "5 minutes");
	const created = task.nextRun;
	core.updateScheduledTask([task], task.id, { type: " Interval ", when: " 5 minutes " }, now);
	assert.equal(task.type, "interval");
	assert.equal(task.schedule, "5 minutes");
	assert.equal(task.nextRun, created);
});
