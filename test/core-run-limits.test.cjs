"use strict";

// Limits, reschedules and scope across runs, updates and restarts.

const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../extensions/scheduler/scheduler-core.cjs");

const { MINUTE, HOUR, DAY } = core;
const NOW = new Date(2026, 6, 5, 12, 0, 0);
const at = (ms) => new Date(NOW.getTime() + ms);
const make = (input) => core.createScheduledTask({ schedule: "5m", action: "shell", command: "x", ...input }, NOW, () => "task_a");
const claim = (tasks, when) => core.markScheduledTaskRunning(tasks, "task_a", when, { runOwner: { pid: 1, attemptId: `a${when.getTime()}` } });
const run = (tasks, when) => {
	claim(tasks, when);
	return core.markScheduledTaskCompleted(tasks, "task_a", when, { code: 0 });
};

test("a cron task whose last occurrence is due survives a reload and still runs", () => {
	const created = core.createScheduledTask({ action: "notify", type: "cron", schedule: "0 0 9 1 1 * 2027", message: "last" }, NOW, () => "task_a");
	const due = new Date(2027, 0, 1, 9, 0, 0, 500);
	const tasks = core.sanitizeTasks([created], due);
	assert.equal(tasks.length, 1);
	assert.deepEqual(core.dueTasks(tasks, due).map((task) => task.id), ["task_a"]);
	assert.equal(core.selectCatchUpCronTasks(tasks, due, { windowHours: 24, maxFire: 5 }).length, 1);
	claim(tasks, due);
	core.markScheduledTaskCompleted(tasks, "task_a", due);
	assert.equal(tasks[0].status, "fired");
	assert.equal(core.sanitizeTasks(tasks, at(400 * DAY))[0].history.length, 1, "its history stays visible");
	assert.throws(() => core.enableScheduledTask(tasks, "task_a", due), /No next run/);
	assert.deepEqual(core.sanitizeTasks([{ ...created, schedule: "not a cron" }], due), []);
});

test("a cron task that skipped its past occurrences shows its next one", () => {
	const task = core.createScheduledTask({ action: "notify", type: "cron", schedule: "0 0 9 * * *", message: "m" }, NOW, () => "task_a");
	const later = new Date(2026, 6, 9, 12, 0, 0);
	assert.match(core.formatTaskLine(task, later), /next=in 21h \(/);
	assert.match(core.formatTaskLine({ ...task, status: "running" }, later), /next=due now/);
	assert.match(core.formatTaskLine({ ...task, schedule: "0 0 9 1 1 * 2026" }, later), /next=due now/);
});

test("an interruption does not count as the failure that stopOn waits for", () => {
	const tasks = [make({ type: "interval", stopOn: "failure" })];
	claim(tasks, NOW);
	core.recoverInterruptedTasks(tasks, NOW);
	assert.deepEqual([tasks[0].status, tasks[0].enabled, tasks[0].stopReason], ["pending", true, undefined]);
	claim(tasks, NOW);
	core.markScheduledTaskCompleted(tasks, "task_a", NOW, { code: 1 });
	assert.match(tasks[0].stopReason, /stopOn=failure/);
});

test("a one-shot rescheduled while it runs, runs again at the new time", () => {
	const tasks = [make()];
	claim(tasks, at(5 * MINUTE));
	core.updateScheduledTask(tasks, "task_a", { schedule: "10m", command: "new" }, at(6 * MINUTE));
	core.markScheduledTaskCompleted(tasks, "task_a", at(20 * MINUTE), { code: 0 });
	assert.deepEqual([tasks[0].status, tasks[0].enabled, tasks[0].nextRun], ["pending", true, at(16 * MINUTE).toISOString()]);
	run(tasks, at(20 * MINUTE));
	assert.deepEqual([tasks[0].status, tasks[0].nextRun, tasks[0].runCount], ["fired", undefined, 2]);
});

test("a rescheduled one-shot still ends at maxRuns", () => {
	const limited = [make({ maxRuns: 1 })];
	claim(limited, at(5 * MINUTE));
	core.updateScheduledTask(limited, "task_a", { schedule: "10m" }, at(6 * MINUTE));
	core.markScheduledTaskCompleted(limited, "task_a", at(7 * MINUTE), { code: 0 });
	assert.equal(limited[0].status, "fired");
});

test("a one-shot that finishes after its deadline is finished, not expired", () => {
	const tasks = [make({ schedule: "1m", expiresIn: "2m" })];
	claim(tasks, at(MINUTE));
	core.markScheduledTaskCompleted(tasks, "task_a", at(3 * MINUTE), { code: 0 });
	assert.equal(tasks[0].status, "fired");
	core.updateScheduledTask(tasks, "task_a", { expiresIn: "1h" }, at(4 * MINUTE));
	assert.deepEqual([tasks[0].status, tasks[0].nextRun], ["fired", undefined], "renewing does not run it again");
});

test("an interrupted one-shot past its deadline is still expired, so renewing it can run it", () => {
	const tasks = [make({ schedule: "1m", expiresIn: "2m" })];
	claim(tasks, at(MINUTE));
	core.recoverInterruptedTasks(tasks, at(3 * MINUTE));
	assert.equal(tasks[0].status, "expired");
});

test("a recurring task that ends by maxRuns after its deadline is finished, not expired", () => {
	const tasks = [make({ type: "interval", maxRuns: 1, expiresIn: "6m" })];
	run(tasks, at(5 * MINUTE));
	assert.equal(tasks[0].status, "fired");
	const late = [make({ type: "interval", maxRuns: 1, expiresIn: "6m" })];
	claim(late, at(5 * MINUTE));
	core.markScheduledTaskCompleted(late, "task_a", at(7 * MINUTE), { code: 0 });
	assert.equal(late[0].status, "fired");
});

test("a task that used up maxRuns needs a higher limit to run again", () => {
	const tasks = [make({ type: "interval", maxRuns: 1 })];
	run(tasks, at(5 * MINUTE));
	const before = structuredClone(tasks);
	const refused = /already ran 1 of 1 times; raise maxRuns/;
	assert.throws(() => core.enableScheduledTask(tasks, "task_a", at(6 * MINUTE)), refused);
	assert.throws(() => core.updateScheduledTask(tasks, "task_a", { enabled: true }, at(6 * MINUTE)), refused);
	assert.throws(() => core.updateScheduledTask(tasks, "task_a", { enabled: true, maxRuns: 1 }, at(6 * MINUTE)), refused);
	assert.deepEqual(tasks, before);
	core.updateScheduledTask(tasks, "task_a", { enabled: true, maxRuns: 2 }, at(6 * MINUTE));
	assert.equal(tasks[0].status, "pending");
	run(tasks, at(11 * MINUTE));
	assert.deepEqual([tasks[0].status, tasks[0].runCount], ["fired", 2]);
	core.updateScheduledTask(tasks, "task_a", { enabled: true, maxRuns: null }, at(12 * MINUTE));
	assert.equal(tasks[0].status, "pending");
});

test("a finished one-shot without maxRuns can still be enabled again", () => {
	const tasks = [make()];
	run(tasks, at(5 * MINUTE));
	assert.equal(core.enableScheduledTask(tasks, "task_a", at(6 * MINUTE)).status, "pending");
});

test("maxRuns cannot be lowered to a count that an active task already reached", () => {
	const tasks = [make({ type: "interval" })];
	run(tasks, at(5 * MINUTE));
	run(tasks, at(10 * MINUTE));
	assert.throws(() => core.updateScheduledTask(tasks, "task_a", { maxRuns: 2 }, at(11 * MINUTE)), /already ran 2 of 2 times/);
	assert.equal(tasks[0].maxRuns, undefined);
	core.updateScheduledTask(tasks, "task_a", { maxRuns: 2, enabled: false }, at(11 * MINUTE));
	assert.equal(tasks[0].enabled, false);
	const running = [make({ type: "interval" })];
	claim(running, at(5 * MINUTE));
	core.updateScheduledTask(running, "task_a", { maxRuns: 1 }, at(5 * MINUTE));
	core.markScheduledTaskCompleted(running, "task_a", at(5 * MINUTE), { code: 0 });
	assert.equal(running[0].status, "fired");
});

test("renewing the deadline of a task that used up maxRuns is refused", () => {
	const tasks = [{ ...make({ type: "interval", maxRuns: 1 }), runCount: 1, status: "expired", enabled: false }];
	assert.throws(() => core.updateScheduledTask(tasks, "task_a", { expiresIn: "1h" }, NOW), /already ran 1 of 1 times/);
});

test("enabling a task with backoff through an update starts again from the base interval", () => {
	const tasks = [make({ type: "interval", schedule: "1m", backoff: { factor: 60, maxInterval: "1h" } })];
	run(tasks, at(MINUTE));
	assert.equal(tasks[0].nextRun, at(MINUTE + HOUR).toISOString());
	core.updateScheduledTask(tasks, "task_a", { enabled: true }, at(2 * MINUTE));
	assert.equal(tasks[0].nextRun, at(3 * MINUTE).toISOString());
	assert.equal(tasks[0].backoff.currentIntervalMs, MINUTE);
});

test("a cwd task that runs elsewhere belongs to the directory that created it", () => {
	const task = make({ scope: "cwd", cwd: "/other", scopeCwd: "/project" });
	assert.deepEqual([task.cwd, task.scopeCwd], ["/other", "/project"]);
	assert.equal(core.taskMatchesScope(task, { cwd: "/project" }), true);
	assert.equal(core.taskMatchesScope(task, { cwd: "/other" }), false);
	assert.equal(core.normalizeTask(JSON.parse(JSON.stringify(task)), NOW).scopeCwd, "/project");
});

test("the scope directory is only saved when it differs, and only for cwd scope", () => {
	assert.equal("scopeCwd" in make({ scope: "cwd", cwd: "/project", scopeCwd: "/project" }), false);
	assert.equal("scopeCwd" in make({ scope: "global", cwd: "/other", scopeCwd: "/project" }), false);
	const saved = make({ scope: "cwd", cwd: "/project" });
	assert.equal(core.taskMatchesScope(saved, { cwd: "/project" }), true, "tasks saved by older versions are unchanged");
	assert.deepEqual(core.normalizeTask(saved, NOW), saved);
	assert.equal("scopeCwd" in core.normalizeTask({ ...saved, scopeCwd: 7 }, NOW), false);
});

test("updates keep a cwd task visible in its project", () => {
	const tasks = [make({ scope: "cwd", cwd: "/project" })];
	core.updateScheduledTask(tasks, "task_a", { cwd: "/other" }, NOW);
	assert.equal(core.taskMatchesScope(tasks[0], { cwd: "/project" }), true);
	core.updateScheduledTask(tasks, "task_a", { cwd: "/project" }, NOW);
	assert.equal("scopeCwd" in tasks[0], false);
	core.updateScheduledTask(tasks, "task_a", { cwd: "/other" }, NOW);
	core.updateScheduledTask(tasks, "task_a", { scope: "global", scopeCwd: "/project" }, NOW);
	assert.equal("scopeCwd" in tasks[0], false);
	core.updateScheduledTask(tasks, "task_a", { scope: "cwd", scopeCwd: "/project" }, NOW);
	assert.equal(core.taskMatchesScope(tasks[0], { cwd: "/project" }), true);
	core.updateScheduledTask(tasks, "task_a", { timeoutMs: 5 }, NOW);
	assert.equal(tasks[0].scopeCwd, "/project");
	const global = [make({ scope: "global", cwd: "/project" })];
	core.updateScheduledTask(global, "task_a", { cwd: "/other" }, NOW);
	assert.equal("scopeCwd" in global[0], false);
});

test("enabling a one-shot that is already running does not run it twice", () => {
	for (const change of [
		(tasks) => core.enableScheduledTask(tasks, "task_a", at(6 * MINUTE)),
		(tasks) => core.updateScheduledTask(tasks, "task_a", { enabled: true }, at(6 * MINUTE)),
		(tasks) => core.updateScheduledTask(tasks, "task_a", { backoff: null }, at(6 * MINUTE)),
	]) {
		const tasks = [make()];
		claim(tasks, at(5 * MINUTE));
		change(tasks);
		core.markScheduledTaskCompleted(tasks, "task_a", at(20 * MINUTE), { code: 0 });
		assert.deepEqual([tasks[0].status, tasks[0].nextRun], ["fired", undefined]);
	}
});

test("a one-shot enabled again after it was disabled while running gets a new run", () => {
	const tasks = [make()];
	claim(tasks, at(5 * MINUTE));
	core.disableScheduledTask(tasks, "task_a", at(6 * MINUTE));
	core.enableScheduledTask(tasks, "task_a", at(6 * MINUTE));
	core.markScheduledTaskCompleted(tasks, "task_a", at(7 * MINUTE), { code: 0 });
	assert.deepEqual([tasks[0].status, tasks[0].nextRun], ["pending", at(11 * MINUTE).toISOString()]);
});

test("a one-shot disabled after it was rescheduled while running stays disabled", () => {
	const tasks = [make({ action: "prompt", prompt: "p" })];
	claim(tasks, at(5 * MINUTE));
	core.updateScheduledTask(tasks, "task_a", { schedule: "10m", enabled: false }, at(6 * MINUTE));
	core.markScheduledTaskCompleted(tasks, "task_a", at(7 * MINUTE), {});
	assert.equal(tasks[0].enabled, false);
	assert.equal(tasks[0].nextRun, undefined);
});

test("maxRuns is only checked by updates that let the task run again", () => {
	const spent = () => { const tasks = [make({ type: "interval", maxRuns: 1 })]; run(tasks, at(5 * MINUTE)); return tasks; };
	assert.equal(core.updateScheduledTask(spent(), "task_a", { name: "n" }, NOW).name, "n");
	assert.equal(core.updateScheduledTask(spent(), "task_a", { maxRuns: 1 }, NOW).status, "fired", "it is finished");
	const disabled = [{ ...make({ type: "interval" }), runCount: 3, enabled: false }];
	assert.equal(core.updateScheduledTask(disabled, "task_a", { maxRuns: 2 }, NOW).maxRuns, 2, "it is disabled");
});

test("enabling an active task without backoff through an update keeps its next run", () => {
	const tasks = [make({ type: "interval" })];
	const { nextRun } = tasks[0];
	core.updateScheduledTask(tasks, "task_a", { enabled: true }, at(MINUTE));
	assert.equal(tasks[0].nextRun, nextRun);
});

test("a cron task that missed its last occurrence fails once catch-up will not run it", () => {
	const last = new Date(2027, 0, 1, 9);
	const created = core.createScheduledTask({ action: "notify", type: "cron", schedule: "0 0 9 1 1 * 2027", message: "last" }, NOW, () => "task_a");
	const after = (ms, limits, change = {}) => {
		const tasks = [{ ...structuredClone(created), ...change }];
		core.failMissedLastCrons(tasks, new Date(last.getTime() + ms), { windowHours: 24, maxFire: 5, ...limits });
		return tasks[0];
	};
	const failed = after(25 * HOUR);
	assert.deepEqual([failed.status, failed.enabled, failed.nextRun, failed.lastStatus], ["failed", false, undefined, "error"]);
	assert.equal(failed.lastError, `Missed its last occurrence (${last.toISOString()})`);
	assert.equal(after(2 * MINUTE, { maxFire: 0 }).status, "failed");
	assert.equal(after(30_000, { maxFire: 0 }).status, "pending", "its own timer may still run it");
	assert.equal(after(23 * HOUR).status, "pending", "catch-up runs it");
	assert.equal(after(-HOUR).status, "pending");
	assert.equal(after(25 * HOUR, {}, { schedule: "0 0 9 1 1 *" }).status, "pending", "it has a next occurrence");
	assert.equal(after(25 * HOUR, {}, { status: "running" }).status, "running");
	assert.equal(after(25 * HOUR, {}, { enabled: false }).status, "pending");
	assert.equal(after(25 * HOUR, {}, { type: "once" }).status, "pending");
});

test("the task list is sorted by the times it shows", () => {
	const cron = core.createScheduledTask({ action: "notify", name: "skipped", type: "cron", schedule: "0 0 9 1 * *", message: "m" }, NOW, () => "task_b");
	const later = new Date(2026, 7, 9, 12, 0, 0);
	const soon = core.createScheduledTask({ action: "notify", name: "soon", schedule: "1h", message: "m" }, later, () => "task_c");
	for (const options of [{}, { includeAll: true }]) assert.match(core.formatTaskList([cron, soon], later, options), /soon[\s\S]*skipped/);
});

test("a running one-shot switched off and on by updates gets a new run at a new time", () => {
	const tasks = [make({ action: "prompt", prompt: "p" })];
	claim(tasks, at(5 * MINUTE));
	core.updateScheduledTask(tasks, "task_a", { enabled: false }, at(6 * MINUTE));
	assert.equal(tasks[0].nextRun, undefined);
	core.updateScheduledTask(tasks, "task_a", { enabled: true }, at(6 * MINUTE));
	core.markScheduledTaskCompleted(tasks, "task_a", at(7 * MINUTE), {});
	assert.deepEqual([tasks[0].status, tasks[0].nextRun], ["pending", at(11 * MINUTE).toISOString()]);
});

test("a task that is not running keeps its time when updates switch it off and on", () => {
	for (const schedule of [{ type: "once", schedule: "2h" }, { type: "interval", schedule: "2h" }, { type: "cron", schedule: "0 0 9 * * *" }]) {
		const tasks = [make({ action: "prompt", prompt: "p", ...schedule })];
		const { nextRun } = tasks[0];
		core.updateScheduledTask(tasks, "task_a", { enabled: false }, at(6 * MINUTE));
		core.updateScheduledTask(tasks, "task_a", { enabled: true }, at(7 * MINUTE));
		assert.equal(tasks[0].nextRun, nextRun, schedule.type);
	}
});

test("a saved task that already used up maxRuns does not run again", () => {
	// 0.11.1 let a finished task be enabled again without raising maxRuns.
	const saved = (values) => ({ ...make({ action: "prompt", prompt: "p", maxRuns: 1 }), runCount: 1, ...values });
	for (const [lastStatus, status] of [["success", "fired"], ["error", "failed"]]) {
		const [task] = core.sanitizeTasks([saved({ lastStatus })], NOW);
		assert.deepEqual([task.enabled, task.status, task.nextRun], [false, status, undefined]);
	}
	const [running] = core.sanitizeTasks([saved({ status: "running" })], NOW);
	assert.deepEqual([running.enabled, running.status], [true, "running"], "a run in progress finishes");
	const [disabled] = core.sanitizeTasks([saved({ enabled: false })], NOW);
	assert.deepEqual([disabled.enabled, disabled.status], [false, "pending"]);
	const [left] = core.sanitizeTasks([saved({ maxRuns: 2 })], NOW);
	assert.deepEqual([left.enabled, left.status], [true, "pending"]);
});
