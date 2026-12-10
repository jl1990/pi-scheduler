const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const core = require("../extensions/scheduler/scheduler-core.cjs");
const { createRefreshLoop } = require("../extensions/scheduler/scheduler-coordination.cjs");
const { createTaskStore } = require("../extensions/scheduler/task-store.cjs");

// Core helpers are also called with tasks written by older releases, which may
// lack fields that today's normalizer always fills in.
const NOW = new Date("2026-12-10T12:00:00Z");

test("pending tasks without a next run sort after scheduled ones", () => {
	const tasks = [
		{ id: "task_none", status: "pending" },
		{ id: "task_later", status: "pending", nextRun: "2026-12-12T00:00:00Z" },
		{ id: "task_due", status: "pending", dueAt: "2026-12-11T00:00:00Z" },
	];
	assert.deepEqual(core.pendingTasks(tasks).map((task) => task.id), ["task_due", "task_later", "task_none"]);
});

test("enabling a legacy task without a type or schedule falls back to its due time as a one-shot", () => {
	const tasks = [{ id: "task_legacy", action: "notify", message: "hi", status: "cancelled", enabled: false, dueAt: "2026-12-11T09:00:00Z" }];
	const task = core.enableScheduledTask(tasks, "task_legacy", NOW);
	assert.equal(task.type, "once");
	assert.equal(task.status, "pending");
	assert.equal(task.enabled, true);
	assert.equal(task.nextRun, "2026-12-11T09:00:00.000Z");
});

test("a completed run on a task without a run count starts counting at one", () => {
	const tasks = [{ id: "task_count", action: "notify", type: "once", schedule: "2026-12-11T09:00:00Z", status: "running", nextRun: "2026-12-10T11:00:00Z" }];
	const task = core.markScheduledTaskCompleted(tasks, "task_count", NOW, { ok: true });
	assert.equal(task.runCount, 1);
});

test("a failed run that was interrupted records 'interrupted' as its wake reason", () => {
	const tasks = [{
		id: "task_int", action: "shell", command: "true", type: "once", schedule: "2026-12-11T09:00:00Z",
		status: "running", nextRun: "2026-12-10T11:00:00Z", interruptedRun: true,
	}];
	const task = core.markScheduledTaskFailed(tasks, "task_int", NOW, new Error("lost"));
	assert.equal(task.result.wakeReason, "interrupted");
	assert.equal(task.result.interrupted, true);
});

test("the refresh loop skips a tick while the previous one is still running", async () => {
	let release;
	let runs = 0;
	const loop = createRefreshLoop({
		intervalMs: 1000,
		run: () => { runs += 1; return new Promise((resolve) => { release = resolve; }); },
		setInterval: () => ({}), clearInterval() {},
	});
	const first = loop.tick(1);
	await loop.tick(1);
	assert.equal(runs, 1, "an overlapping tick does not start a second refresh");
	release();
	await first;
	const third = loop.tick(1);
	assert.equal(runs, 2, "the next tick runs once the first finished");
	release();
	await third;
});

test("the store reads a legacy state file that is a bare task array", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-scheduler-legacy-"));
	try {
		const stateFile = path.join(dir, "tasks.json");
		await fs.writeFile(stateFile, JSON.stringify([{ id: "task_old" }]));
		const store = createTaskStore({ stateFile, sanitize: (tasks) => tasks });
		const { tasks, revision } = await store.read();
		assert.deepEqual(tasks, [{ id: "task_old" }]);
		assert.equal(revision, 0);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("a duration made only of separators is not a duration", () => {
	assert.equal(core.parseDurationMs(","), null);
	assert.equal(core.parseDurationMs("and"), null);
	assert.throws(() => core.parseWhen("and", NOW), /Could not parse scheduled time: and/);
});
