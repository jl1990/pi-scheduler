"use strict";

// The scheduler's view of tasks.json and of the clock: changes by other
// processes, a file that is deleted or restored, a failed start, and tasks
// that became overdue while their timers did not run.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const core = require("../extensions/scheduler/scheduler-core.cjs");
const { until } = require("./helpers/runtime-harness.cjs");
const { deferred, makeTask, makeRunning, sharedState } = require("./helpers/shared-state.cjs");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const HOUR = 60 * 60_000;
const messages = (tasks) => Array.from(tasks, (task) => task.message);

// A wall clock that can jump while timers, which are monotonic, do not notice.
function clock(state = { offset: 0 }) {
	state.Date = class extends Date {
		constructor(...args) { super(...(args.length ? args : [Date.now() + state.offset])); }
		static now() { return Date.now() + state.offset; }
	};
	return state;
}

// performance.now() of a scheduler, for limits that the wall clock must not move.
function monotonic(state = { offset: 0 }) {
	state.performance = { now: () => performance.now() + state.offset };
	return state;
}

// The scheduler's snapshot in memory, as the widget draws it.
function showWidget(h) {
	h.context.hasUI = true;
	h.context.ui = {
		notify() {}, setStatus() {},
		setWidget: (_id, content) => { h.widget = content; },
	};
}
function widget(h) {
	const content = typeof h.widget === "function" ? h.widget().render(200) : h.widget;
	return Array.from(content ?? []).join("\n");
}

// Crons that only fire when the test says so.
function crons() {
	const armed = new Set();
	return {
		armed,
		Cron: class {
			constructor(schedule, callback) { this.fire = callback; armed.add(this); }
			stop() { armed.delete(this); }
		},
	};
}

test("a task added by another process just before a claim is armed at once", async (t) => {
	const gate = deferred();
	const shared = await sharedState(t);
	const hooks = {};
	const h = await shared.open({ hooks, exec: () => gate.promise });
	await h.start();
	await h.call("schedule_task", { action: "shell", command: "long", schedule: "0.02s" });
	hooks.beforeTransact = async () => {
		hooks.beforeTransact = undefined;
		await shared.store.transact((tasks) => { tasks.push(makeTask({ message: "external", due: 0 })); });
	};
	await until(() => h.shown().includes("🔔 external"), "fired while the command still runs", 1500).finally(() => {
		gate.resolve({ code: 0, stdout: "", stderr: "" });
	});
});

test("a deleted state file is accepted as the new state", async (t) => {
	const shared = await sharedState(t, { revision: 40, tasks: [makeTask({ message: "old" })] });
	const h = await shared.open();
	await h.start();
	await fs.rm(shared.file);
	await h.call("schedule_task", { action: "notify", message: "new", schedule: "0.05s" });
	const listed = await h.call("list_scheduled_tasks", {});
	assert.deepEqual(messages(listed.details.tasks), ["new"]);
	await until(() => h.shown().includes("🔔 new"), "the new task fires");
});

test("a refresh accepts a state file restored to an older revision", async (t) => {
	const shared = await sharedState(t, { revision: 40, tasks: [makeTask({ message: "newer" })] });
	const h = await shared.open();
	await h.start();
	await shared.write({ revision: 3, tasks: [makeTask({ message: "restored", due: 50 })] });
	await h.refresh();
	await until(() => h.shown().includes("🔔 restored"), "the restored task fires");
});

test("listing tasks also accepts a restored state file", async (t) => {
	const shared = await sharedState(t, { revision: 40, tasks: [makeTask({ message: "newer" })] });
	const h = await shared.open();
	await h.start();
	await shared.write({ revision: 3, tasks: [makeTask({ message: "restored" })] });
	const listed = await h.call("list_scheduled_tasks", {});
	assert.deepEqual(messages(listed.details.tasks), ["restored"]);
});

for (const kept of [true, false]) test(`a command that a restored state file ${kept ? "still lists can be cancelled" : "no longer lists is left to finish"}`, async (t) => {
	const gate = deferred();
	const shared = await sharedState(t, { revision: 40, tasks: [makeTask({ action: "shell", command: "slow", due: -1000 })] });
	let signal;
	const h = await shared.open({ exec: (_shell, _args, options) => { signal = options.signal; return gate.promise; } });
	await h.start();
	await until(() => signal, "started");
	const state = await shared.read();
	await shared.write({ ...state, revision: 5, ...(kept ? {} : { tasks: [] }) });
	await h.refresh();
	assert.equal(signal.aborted, false);
	if (kept) {
		await h.call("cancel_scheduled_task", { id: state.tasks[0].id });
		assert.equal(signal.aborted, true);
	}
	gate.resolve({ code: 0, stdout: "", stderr: "" });
	await h.settle();
});

test("a restored file whose interrupted runs are recovered at once is also accepted", async (t) => {
	const shared = await sharedState(t, { revision: 40 });
	const h = await shared.open();
	await h.start();
	// Recovery saves revision 41 again, the revision already installed.
	await shared.write({ revision: 40, tasks: [makeRunning({ type: "interval", message: "restored" })] });
	await h.refresh();
	const listed = await h.call("list_scheduled_tasks", {});
	assert.deepEqual(messages(listed.details.tasks), ["restored"]);
});

test("a task that only existed in a deleted state file does not write in a loop when it is due", async (t) => {
	const shared = await sharedState(t, { revision: 40 });
	const h = await shared.open();
	await h.start();
	await h.call("schedule_task", { action: "notify", message: "ghost", schedule: "0.1s" });
	await fs.rm(shared.file);
	await sleep(400);
	assert.ok((await shared.read()).revision <= 2);
	assert.deepEqual(h.shown(), []);
});

test("a state file that cannot be read after it was replaced is left to the next refresh", async (t) => {
	const shared = await sharedState(t, { revision: 40 });
	const hooks = {};
	const h = await shared.open({ hooks });
	await h.start();
	await fs.rm(shared.file);
	hooks.read = async () => { throw new Error("store unavailable"); };
	await h.call("schedule_task", { action: "notify", message: "new", schedule: "0.05s" });
	hooks.read = undefined;
	await h.refresh();
	await until(() => h.shown().includes("🔔 new"), "the new task fires");
});

test("a slow read that a newer write overtook does not replace it", async (t) => {
	const shared = await sharedState(t, { revision: 40 });
	const hooks = {};
	const h = await shared.open({ hooks });
	showWidget(h);
	await h.start();
	await shared.write({ revision: 2 });
	hooks.read = async (store) => {
		hooks.read = undefined;
		const snapshot = await store.read();
		await h.call("schedule_task", { action: "notify", name: "newer", message: "newer", schedule: "1h" });
		return snapshot;
	};
	await h.refresh();
	// Look before anything reads or writes the file again. The widget shows what is in memory.
	assert.match(widget(h), /newer/);
	const { details } = await h.call("cancel_scheduled_task", { id: (await shared.read()).tasks[0].id });
	assert.equal(details.task.message, "newer");
	assert.deepEqual(messages((await shared.read()).tasks), ["newer"]);
});

test("a store error during session start does not stop the refresh loop or the widget", async (t) => {
	const shared = await sharedState(t);
	await fs.writeFile(shared.file, "{");
	const h = await shared.open();
	showWidget(h);
	await assert.rejects(h.start(), /JSON/, "Pi still reports the error");
	assert.equal(h.refreshing(), true);
	assert.equal(h.refreshing(1000), true, "the widget's countdowns tick");
	const cron = makeTask({ type: "cron", schedule: "*/5 * * * *", due: -12 * 60_000, message: "missed cron" });
	await shared.write({ revision: 5, tasks: [makeTask({ message: "after repair", due: -1000 }), makeRunning({ type: "interval", message: "stuck" }), cron] });
	await h.refresh();
	await until(() => h.shown().length === 2, "tasks run once the store works");
	assert.deepEqual([...h.shown()].sort(), ["🔔 after repair", "🔔 missed cron"]);
	assert.equal((await shared.read()).tasks[1].status, "pending");
});

test("a session that ends while its start fails does not start the refresh loop", async (t) => {
	const shared = await sharedState(t);
	const hooks = {};
	const h = await shared.open({ hooks });
	hooks.beforeTransact = async () => {
		hooks.beforeTransact = undefined;
		await h.stop();
		throw new Error("store unavailable");
	};
	await assert.rejects(h.start(), /store unavailable/);
	assert.equal(h.refreshing(), false);
});

for (const type of ["once", "interval"]) {
	test(`the refresh runs a ${type} task that became overdue while the machine slept, once`, async (t) => {
		const time = clock();
		const shared = await sharedState(t, { tasks: [makeTask({ type, schedule: "1h", message: "due", expiresIn: "9h" })] });
		const h = await shared.open({ sandbox: { Date: time.Date } });
		await h.start();
		await h.refresh();
		await sleep(20);
		assert.deepEqual(h.shown(), []);
		time.offset = 2 * HOUR;
		await h.refresh();
		await until(() => h.shown().length > 0, "task fired");
		await h.settle();
		await h.refresh();
		await sleep(20);
		assert.deepEqual(h.shown(), ["🔔 due"]);
		assert.equal((await shared.read()).tasks[0].runCount, 1);
	});
}

test("the refresh leaves an overdue task that is already running alone", async (t) => {
	const gate = deferred();
	let runs = 0;
	const shared = await sharedState(t, { tasks: [makeTask({ action: "shell", command: "slow", type: "interval", due: -1000 })] });
	const h = await shared.open({ exec: () => { runs++; return gate.promise; } });
	await h.start();
	await until(() => runs === 1, "started");
	await h.refresh();
	await sleep(20);
	gate.resolve({ code: 0, stdout: "", stderr: "" });
	await h.settle();
	assert.equal(runs, 1);
});

// Another Pi runs the task, and the state from before its claim is restored.
async function restoredWhileOtherRuns(t, { due = -1000, env, sandbox, ...input } = {}) {
	const time = monotonic();
	const runs = [];
	const updatedAt = new Date(Date.now() - 60_000).toISOString();
	// Only the backup is old. Backdating the initial file would simulate an
	// extra restore before the other process even gets its first claim.
	const shared = await sharedState(t, { revision: 40, tasks: [makeTask({ action: "shell", command: "slow", scope: "global", due, ...input })] });
	const backup = { ...await shared.read(), updatedAt };
	const claim = () => shared.store.transact((tasks) => {
		core.markScheduledTaskRunning(tasks, tasks[0].id, new Date(), { runOwner: { pid: process.ppid, attemptId: "other" } });
	});
	await claim();
	const open = () => shared.open({
		env, exec: async (_shell, [, command]) => { runs.push(command); return { code: 0, stdout: "", stderr: "" }; },
		sandbox: { performance: time.performance, ...sandbox },
	});
	const h = await open();
	await h.start();
	return { shared, h, open, time, runs, backup, claim, restore: () => shared.write(backup) };
}

async function assertHeld({ shared, time, runs }, h) {
	await sleep(50);
	const { revision } = await shared.read();
	time.offset += 9000;
	await h.refresh();
	await sleep(50);
	assert.deepEqual(runs, [], "it waits for the owner to claim the task again");
	assert.equal((await shared.read()).revision, revision, "without writing");
}

async function assertRunsAfterwards({ time, runs }, h) {
	time.offset += 1500;
	await h.refresh();
	await until(() => runs.length > 0, "run after the wait");
	await h.settle();
	assert.deepEqual(runs, ["slow"]);
}

for (const back of [0, 1, 30]) test(`a command of a state restored ${back} revisions back waits until another Pi could claim it again`, async (t) => {
	const x = await restoredWhileOtherRuns(t);
	await x.shared.write({ ...x.backup, revision: (await x.shared.read()).revision - back });
	await x.h.refresh();
	await assertHeld(x, x.h);
	await assertRunsAfterwards(x, x.h);
});

test("a command that its owner claimed again after a restore is not run by another Pi", async (t) => {
	const x = await restoredWhileOtherRuns(t);
	await x.restore();
	await x.h.refresh();
	await x.claim();
	x.time.offset += 20_000;
	await x.h.refresh();
	await x.h.settle();
	assert.deepEqual(x.runs, []);
	assert.equal((await x.shared.read()).tasks[0].runOwner.attemptId, "other");
});

for (const type of ["once", "cron"]) test(`a ${type} claim that is the first to see the restored state is not made, and not lost either`, async (t) => {
	const { armed, Cron } = crons();
	const x = await restoredWhileOtherRuns(t, { type, ...(type === "cron" && { schedule: "0 0 * * * *" }), sandbox: { Cron }, env: { PI_SCHEDULER_CATCHUP_MAX: "0" } });
	// It is about to run the task when the other Pi claims it, and the claim is lost.
	await x.shared.store.transact((tasks) => { tasks[0] = { ...x.backup.tasks[0], nextRun: new Date(Date.now() + 300).toISOString() }; });
	await x.h.refresh();
	await x.restore();
	if (type === "cron") [...armed][0].fire();
	else await sleep(300);
	await until(async () => (await x.shared.read()).revision === 41, "it tried to claim it");
	await assertHeld(x, x.h);
	await assertRunsAfterwards(x, x.h);
});

test("a restore just before /reload is noticed by the next instance", async (t) => {
	const x = await restoredWhileOtherRuns(t);
	await x.restore();
	await x.h.stop("reload");
	const next = await x.open();
	await next.start("reload");
	await assertHeld(x, next);
	await assertRunsAfterwards(x, next);
});

for (const [what, age, held] of [["was just restored", 60_000, true], ["another Pi just wrote", 0, false]]) {
	test(`a Pi that starts on a state file that ${what} ${held ? "waits" : "does not wait"} with its commands`, async (t) => {
		const time = monotonic();
		const runs = [];
		const shared = await sharedState(t, {
			updatedAt: new Date(Date.now() - age).toISOString(),
			tasks: [makeTask({ action: "shell", command: "slow", scope: "global", due: -1000 })],
		});
		const h = await shared.open({ exec: async () => { runs.push("slow"); return { code: 0, stdout: "", stderr: "" }; }, sandbox: { performance: time.performance } });
		await h.start();
		if (held) await assertHeld({ shared, time, runs }, h);
		await assertRunsAfterwards({ time, runs }, h);
	});
}

test("a fresh Pi waits even when another Pi already saved the restored backup at startup", async (t) => {
	const x = await restoredWhileOtherRuns(t);
	await x.restore();
	// Each Pi starts with no memory of the file. Only the owner knows it is running.
	const freshPi = () => x.shared.open({
		modules: { "./scheduler-coordination.cjs": () => ({ seenStates: new Map(), liveAttempts: new Map() }) },
		sandbox: { performance: x.time.performance },
		exec: async (_shell, [, command]) => { x.runs.push(command); return { code: 0, stdout: "", stderr: "" }; },
	});
	const second = await freshPi();
	await second.start();
	assert.notEqual((await x.shared.read()).updatedAt, x.backup.updatedAt);
	const third = await freshPi();
	await third.start();
	await assertHeld(x, third);
	await x.claim();
	x.time.offset += 20_000;
	for (const pi of [second, third]) {
		await pi.refresh();
		await pi.settle();
	}
	assert.deepEqual(x.runs, []);
	assert.equal((await x.shared.read()).tasks[0].runOwner.attemptId, "other");
});

test("a Pi that starts long after a state file was restored does not wait with its commands", async (t) => {
	const time = clock();
	const runs = [];
	const shared = await sharedState(t, { updatedAt: "2026-01-01T00:00:00.000Z", tasks: [makeTask({ action: "shell", command: "slow", scope: "global", due: -1000 })] });
	time.offset = 11_000;
	const h = await shared.open({ exec: async () => { runs.push("slow"); return { code: 0, stdout: "", stderr: "" }; }, sandbox: { Date: time.Date } });
	await h.start();
	await until(() => runs.length > 0, "run");
});

test("a state file that was missing for a while also counts as restored", async (t) => {
	const x = await restoredWhileOtherRuns(t);
	await fs.rm(x.shared.file);
	await x.h.refresh();
	await x.restore();
	await x.h.refresh();
	await assertHeld(x, x.h);
	await assertRunsAfterwards(x, x.h);
});

test("a restored state that another Pi has already saved again also counts as restored", async (t) => {
	const x = await restoredWhileOtherRuns(t);
	await x.shared.write({ ...x.backup, revision: 30 });
	await x.shared.store.transact(() => {});
	await x.h.refresh();
	await assertHeld(x, x.h);
	await assertRunsAfterwards(x, x.h);
});

for (const saved of [false, true]) test(`a newer backup that replaces an older one also counts as restored: ${saved ? "saved" : "not saved"} in between`, async (t) => {
	const x = await restoredWhileOtherRuns(t);
	const date = (ago) => new Date(Date.now() - ago).toISOString();
	await x.shared.write({ revision: 20, updatedAt: date(90_000) });
	await x.h.refresh();
	if (saved) await x.shared.store.transact(() => {});
	await x.h.refresh();
	x.time.offset += 11_000;
	await x.shared.write({ ...x.backup, revision: 30, updatedAt: date(60_000) });
	await x.h.refresh();
	await assertHeld(x, x.h);
	await assertRunsAfterwards(x, x.h);
});

for (const middle of [22, 30]) test(`successively newer backups (20, ${middle}, 40) still give the owner time to reclaim`, async (t) => {
	const x = await restoredWhileOtherRuns(t);
	for (const revision of [20, middle]) {
		await x.shared.write({ revision, updatedAt: new Date(Date.now() - (60 - revision) * 3000).toISOString() });
		await x.h.refresh();
		x.time.offset += 11_000;
	}
	await x.restore();
	await x.h.refresh();
	await assertHeld(x, x.h);
	await assertRunsAfterwards(x, x.h);
});

test("a running Pi sees a restore even if it missed the backup and its revision increased", async (t) => {
	const shared = await sharedState(t, { revision: 30 });
	const time = monotonic();
	const runs = [];
	const h = await shared.open({
		sandbox: { performance: time.performance },
		exec: async (_shell, [, command]) => { runs.push(command); return { code: 0, stdout: "", stderr: "" }; },
	});
	await h.start();
	// Another Pi saved the backup, claimed the command and is still running
	// it. A third Pi has already rewritten the restored file before our tick.
	await shared.write({
		revision: 40, updatedAt: new Date(Date.now() - 60_000).toISOString(),
		tasks: [makeTask({ action: "shell", command: "slow", scope: "global", due: -1000 })],
	});
	await shared.store.transact(() => {});
	await h.refresh();
	await assertHeld({ shared, time, runs }, h);
	await shared.store.transact(() => {});
	await assertRunsAfterwards({ time, runs }, h);
});

test("a backup that replaces a new state file also counts as restored", async (t) => {
	const x = await restoredWhileOtherRuns(t);
	await fs.rm(x.shared.file);
	await x.shared.store.transact(() => {});
	await x.h.refresh();
	x.time.offset += 11_000;
	// Its revision is higher than that of the new file.
	await x.restore();
	await x.h.refresh();
	await assertHeld(x, x.h);
	await assertRunsAfterwards(x, x.h);
});

// The clocks of the disk, and of another computer that saves there, can differ.
// Its first save after a restore can look like another one, but no later ones.
// A task that runs saves twice, so a refresh can see more than one save at once.
for (const [when, first] of [["is saved", { revision: 101, ago: 0 }], ["was restored", { revision: 50, ago: 60_000 }]]) for (const saves of [1, 2]) {
	test(`commands do not wait again and again because of the date of what others save after a state ${when}: ${saves} at once`, async (t) => {
		const time = monotonic();
		const runs = [];
		const shared = await sharedState(t, { revision: 99 });
		const save = (revision, ago, tasks) => shared.write({ revision, updatedAt: new Date(Date.now() - ago).toISOString(), tasks });
		const h = await shared.open({ exec: async () => { runs.push("slow"); return { code: 0, stdout: "", stderr: "" }; }, sandbox: { performance: time.performance } });
		await h.start();
		await save(first.revision, first.ago);
		await h.refresh();
		time.offset += 11_000;
		await save(first.revision + saves, first.ago + 8_000);
		await h.refresh();
		time.offset += 11_000;
		await save(first.revision + 2 * saves, first.ago + 16_000, [makeTask({ action: "shell", command: "slow", scope: "global", due: -1000 })]);
		await h.refresh();
		await until(() => runs.length > 0, "run");
	});
}

for (const saves of [2, 10, 12]) test(`a slow writer cannot hold a command indefinitely with ${saves} saves per refresh`, async (t) => {
	const time = monotonic();
	const shared = await sharedState(t, { revision: 199 });
	const runs = [];
	const h = await shared.open({
		sandbox: { performance: time.performance },
		exec: async () => { runs.push(time.offset); return { code: 0, stdout: "", stderr: "" }; },
	});
	await h.start();
	// With two saves the revision always grows. With more, start from a restore
	// well below the original revision and let a busy writer advance it.
	const task = makeTask({ action: "shell", command: "slow", due: -1000 });
	for (time.offset = 0; time.offset <= 40_000; time.offset += 5000) {
		const previous = await shared.read();
		const revision = saves === 2 ? previous.revision + 1 : time.offset === 0 ? 20 : previous.revision + saves;
		await shared.write({
			revision, updatedAt: new Date(Date.now() - 2500).toISOString(),
			tasks: time.offset === 0 ? [task] : previous.tasks,
		});
		// The second writer has the disk's clock and saves before our refresh.
		if (saves === 2) await shared.store.transact(() => {});
		await h.refresh();
		await sleep(40);
		if (runs.length) await h.settle();
	}
	assert.equal(runs.length, 1, "the command must run even while the writes continue");
	assert.ok(runs[0] <= 20_000, "at most one extra refresh after the restore hold");
});

test("the first state file that another Pi writes does not make commands wait", async (t) => {
	const runs = [];
	const shared = await sharedState(t);
	await fs.rm(shared.file);
	const h = await shared.open({ exec: async () => { runs.push("slow"); return { code: 0, stdout: "", stderr: "" }; } });
	await h.start();
	await shared.store.transact((tasks) => { tasks.push(makeTask({ action: "shell", command: "slow", scope: "global", due: -1000 })); });
	await h.refresh();
	await until(() => runs.length > 0, "run");
});

// The clock and the time since the start move on together, as they do while Pi runs.
async function restoredCommands(t, tasks, env) {
	const time = clock(monotonic());
	const runs = [];
	const shared = await sharedState(t, { updatedAt: new Date(Date.now() - 60_000).toISOString(), tasks });
	const h = await shared.open({
		env, exec: async (_shell, [, command]) => { runs.push(command); return { code: 0, stdout: "", stderr: "" }; },
		sandbox: { performance: time.performance, Date: time.Date },
	});
	await h.start();
	await sleep(50);
	return { h, runs, shared, time };
}

test("a missed cron command is not lost if its catch-up window closes while it waits, and holds up no other task", async (t) => {
	const missed = (due, input) => makeTask({ type: "cron", schedule: "0 0 1 1 *", scope: "global", due, ...input });
	const x = await restoredCommands(t, [
		missed(-60_000, { action: "shell", command: "newer" }),
		missed(-3_592_000, { action: "shell", command: "older" }),
		missed(-3_000_000, { action: "prompt", prompt: "go" }),
	], { PI_SCHEDULER_CATCHUP_WINDOW_H: "1" });
	assert.deepEqual(x.runs, []);
	assert.equal(x.h.turns().length, 1);
	x.time.offset += 11_000;
	await x.h.refresh();
	await until(() => x.runs.length === 2, "both run after the wait");
	await x.h.settle();
	assert.deepEqual(x.runs, ["newer", "older"]);
});

for (const [how, off, on] of [
	["disabled", ({ h }, id) => h.call("manage_scheduled_task", { action: "disable", id }), ({ h }, id) => h.call("manage_scheduled_task", { action: "enable", id })],
	["cancelled", ({ h }, id) => h.call("cancel_scheduled_task", { id }), ({ h }, id) => h.call("manage_scheduled_task", { action: "enable", id })],
	["disabled in a first backup", ({ shared, task }) => shared.write({ revision: 30, tasks: [{ ...task, enabled: false }] }), ({ shared, task }) => shared.write({ revision: 29, tasks: [task] })],
]) test(`a command that is ${how} and enabled again while it waits still runs`, async (t) => {
	const task = makeTask({ action: "shell", command: "slow", schedule: "3s", scope: "global", due: -1000 });
	const x = await restoredCommands(t, [task]);
	await off({ ...x, task }, task.id);
	await x.h.refresh();
	await on({ ...x, task }, task.id);
	await x.h.refresh();
	x.time.offset += 11_000;
	await x.h.refresh();
	await until(() => x.runs.length > 0, "run");
	await x.h.settle();
	assert.equal((await x.shared.read()).tasks[0].status, "fired");
});

test("a restored command whose deadline passes while it waits does not run", async (t) => {
	const task = makeTask({ action: "shell", command: "slow", scope: "global", due: -1000 });
	task.expiresAt = new Date(Date.now() + 8_000).toISOString();
	const { h, runs, shared, time } = await restoredCommands(t, [task]);
	time.offset += 11_000;
	await h.refresh();
	await until(async () => (await shared.read()).tasks[0].status === "expired", "expired");
	assert.deepEqual(runs, []);
});

test("a new command does not wait after the state file was deleted", async (t) => {
	const x = await restoredWhileOtherRuns(t);
	await fs.rm(x.shared.file);
	await x.h.call("schedule_task", { action: "shell", command: "new", schedule: "0.05s" });
	await until(() => x.runs.length > 0, "run");
	assert.deepEqual(x.runs, ["new"]);
});

test("a session that ends while a restored command waits does not run it", async (t) => {
	const x = await restoredWhileOtherRuns(t);
	await x.restore();
	await x.h.refresh();
	await sleep(50);
	await x.h.stop();
	await x.h.settle();
	x.time.offset += 20_000;
	await sleep(20);
	assert.deepEqual(x.runs, []);
	assert.equal((await x.shared.read()).tasks[0].status, "pending");
});

async function missedWhileRunning(t, { env, tasks = 1, startup = 0 } = {}) {
	const time = clock();
	const cron = crons();
	// Rare enough that no other occurrence falls into the test.
	const cronTask = (message, due) => makeTask({ type: "cron", schedule: "0 0 0 29 2 *", message, due });
	const shared = await sharedState(t, { tasks: [
		...Array.from({ length: startup }, (_, n) => cronTask(`startup ${n}`, -5 * HOUR)),
		...Array.from({ length: tasks }, (_, n) => cronTask(`cron ${n}`, HOUR)),
	] });
	const h = await shared.open({ env, sandbox: { Date: time.Date, Cron: cron.Cron } });
	await h.start();
	await h.settle();
	time.offset = 90 * 60_000;
	return { h, time, cron, shared, fired: () => h.shown().filter((text) => text.startsWith("🔔 cron")) };
}

test("a cron occurrence lost to a rearm is caught up once by the refresh", async (t) => {
	const { h, cron, shared, fired } = await missedWhileRunning(t);
	const lost = [...cron.armed][0];
	// Another process saves something, so every timer is rearmed for the future.
	await shared.store.transact(() => {});
	await h.refresh();
	await until(() => fired().length === 1, "caught up");
	await h.settle();
	lost.fire();
	await h.refresh();
	await h.settle();
	assert.equal(fired().length, 1);
	assert.equal((await shared.read()).tasks[0].runCount, 1);
});

test("a cron tick that is only seconds old is left to its own timer", async (t) => {
	const { h, time, fired, shared } = await missedWhileRunning(t);
	time.offset = 0;
	const [task] = (await shared.read()).tasks;
	time.offset = Date.parse(task.nextRun) - Date.now() + 2000;
	await h.refresh();
	await h.settle();
	assert.deepEqual(fired(), []);
});

test("catching up during a session stays inside the limits set for its start", async (t) => {
	await t.test("a maximum of 0 disables it", async (t) => {
		const { h, fired } = await missedWhileRunning(t, { env: { PI_SCHEDULER_CATCHUP_MAX: "0" } });
		await h.refresh();
		await h.settle();
		assert.deepEqual(fired(), []);
	});
	await t.test("an occurrence outside the window is not run", async (t) => {
		const { h, fired } = await missedWhileRunning(t, { env: { PI_SCHEDULER_CATCHUP_WINDOW_H: "0.1" } });
		await h.refresh();
		await h.settle();
		assert.deepEqual(fired(), []);
	});
	await t.test("the maximum counts the tasks caught up at the start", async (t) => {
		const { h, fired } = await missedWhileRunning(t, { env: { PI_SCHEDULER_CATCHUP_MAX: "3" }, tasks: 4, startup: 2 });
		for (let n = 0; n < 3; n++) {
			await h.refresh();
			await h.settle();
		}
		assert.equal(fired().length, 1);
	});
});

test("a refresh does not start a second catch-up while one is still running", async (t) => {
	const gate = deferred();
	let runs = 0;
	const cron = () => makeTask({ action: "shell", command: "slow", type: "cron", schedule: "0 0 * * * *", due: -2 * HOUR });
	const shared = await sharedState(t, { tasks: [cron(), cron()] });
	const h = await shared.open({ exec: () => { runs++; return gate.promise; } });
	await h.start();
	await until(() => runs === 1, "first one started");
	await h.refresh();
	await sleep(20);
	assert.equal(runs, 1, "missed runs start one after the other");
	gate.resolve({ code: 0, stdout: "", stderr: "" });
	await until(() => runs === 2, "second one started");
	await h.settle();
});

test("missed crons that another process ran do not use up the catch-up limit", async (t) => {
	const env = { PI_SCHEDULER_CATCHUP_MAX: "3" };
	const missed = (from) => Array.from({ length: 3 }, (_, n) =>
		makeTask({ type: "cron", schedule: "0 0 0 29 2 *", scope: "global", message: `cron ${from + n}`, due: -60_000 }));
	const shared = await sharedState(t);
	const hooks = {};
	const h = await shared.open({ env, hooks });
	await h.start();
	await shared.write({ revision: 5, tasks: missed(0) });
	// The other process claims each task between this one's refresh and its claim.
	hooks.beforeTransact = async () => {
		await shared.store.transact((tasks) => { for (const task of tasks) task.nextRun = task.dueAt = new Date(Date.now() + HOUR).toISOString(); });
	};
	await h.refresh();
	await h.settle();
	assert.deepEqual(h.shown(), []);
	hooks.beforeTransact = undefined;
	await shared.write({ revision: 50, tasks: missed(3) });
	await h.refresh();
	await until(() => h.shown().length === 3, "caught up here");
});

test("a cron task that missed its last occurrence ends at session start, if catch-up will not run it", async (t) => {
	const last = new Date(Date.now() - 2 * HOUR);
	const schedule = `0 0 ${last.getHours()} ${last.getDate()} ${last.getMonth() + 1} * ${last.getFullYear()}`;
	const cron = (scope) => ({ ...makeTask({ type: "cron", schedule: "0 0 * * * *", scope, message: scope, due: -2 * HOUR }), schedule });
	const env = { PI_SCHEDULER_CATCHUP_MAX: "0" };
	const shared = await sharedState(t, { tasks: [cron("session"), cron("global")] });
	await (await shared.open({ env, mode: "print" })).start();
	assert.deepEqual((await shared.read()).tasks.map(({ status }) => status), ["failed", "pending"], "print mode leaves shared tasks alone");
	await (await shared.open({ env })).start();
	assert.deepEqual((await shared.read()).tasks.map(({ status }) => status), ["failed", "failed"]);
});

test("the widget shows and sorts a skipped cron by its real next run", async (t) => {
	const cron = { ...makeTask({ name: "skipped", type: "cron", schedule: "0 0 0 29 2 *", message: "m", due: -48 * HOUR }) };
	const shared = await sharedState(t, { tasks: [cron, makeTask({ name: "soon", schedule: "1h" })] });
	const h = await shared.open();
	showWidget(h);
	await h.start();
	const lines = widget(h).split("\n");
	assert.match(lines[1], /soon/);
	assert.match(lines[2], /skipped .* in \d+d/);
});

test("a restored file that others wrote back up to the same revision is noticed by a refresh", async (t) => {
	const shared = await sharedState(t, { revision: 41, tasks: [makeTask({ message: "newer" })] });
	const h = await shared.open();
	await h.start();
	const { revision } = await shared.read();
	await shared.write({ revision: revision - 1, updatedAt: "2026-01-01T00:00:00.000Z" });
	await shared.store.transact((tasks) => { tasks.push(makeTask({ message: "restored", due: 50 })); });
	assert.equal((await shared.read()).revision, revision);
	await h.refresh();
	await until(() => h.shown().includes("🔔 restored"), "the restored task fires");
});

test("a write that lands on a restored file at the same revision arms its tasks", async (t) => {
	const shared = await sharedState(t, { revision: 41, tasks: [makeTask({ action: "prompt", prompt: "wake", due: -1000 })] });
	const h = await shared.open();
	let idle = false;
	h.context.isIdle = () => idle;
	await h.start();
	await until(async () => (await shared.read()).pendingWakes.length === 1, "wake held");
	await h.settle();
	const { revision } = await shared.read();
	await shared.write({ revision: revision - 1 });
	await shared.store.transact((tasks) => { tasks.push(makeTask({ message: "restored", due: 200 })); });
	idle = true;
	await h.events.agent_settled({}, h.context); // sends the wake and saves that
	await until(async () => (await shared.read()).revision > revision, "saved");
	await until(() => h.shown().includes("🔔 restored"), "the restored task fires");
});

for (const back of [0, 1]) test(`a command that a state file restored ${back} revisions back no longer lists is not stopped by later writes`, async (t) => {
	const gate = deferred();
	const shared = await sharedState(t, { revision: 40, tasks: [makeTask({ action: "shell", command: "slow", due: -1000 })] });
	let signal;
	const h = await shared.open({ exec: (_shell, _args, options) => { signal = options.signal; return gate.promise; } });
	await h.start();
	await until(() => signal, "started");
	const { revision } = await shared.read();
	await shared.write({ revision: revision - back });
	await h.refresh();
	for (let n = 0; n < 3; n++) await h.call("schedule_task", { action: "notify", message: "x", schedule: "1h" });
	assert.equal(signal.aborted, false);
	gate.resolve({ code: 0, stdout: "", stderr: "" });
	await h.settle();
});

test("a last cron occurrence over the catch-up limit is kept for the next session start", async (t) => {
	const at = new Date(Math.floor((Date.now() - HOUR) / 1000) * 1000);
	const schedule = `${at.getSeconds()} ${at.getMinutes()} ${at.getHours()} ${at.getDate()} ${at.getMonth() + 1} * ${at.getFullYear()}`;
	const task = (message) => {
		const made = makeTask({ message, due: at.getTime() - Date.now() });
		return Object.assign(made, { type: "cron", schedule, whenText: schedule, nextRun: at.toISOString(), dueAt: at.toISOString() });
	};
	const shared = await sharedState(t, { tasks: [task("one"), task("two")] });
	const env = { PI_SCHEDULER_CATCHUP_MAX: "1" };
	const first = await shared.open({ env });
	await first.start();
	await until(() => first.shown().length === 1, "one caught up");
	await first.settle();
	await first.refresh();
	await first.settle();
	assert.deepEqual((await shared.read()).tasks.map(({ status }) => status).sort(), ["fired", "pending"]);
	await first.stop();
	const second = await shared.open({ env });
	await second.start();
	await until(() => second.shown().length === 1, "the other one runs at the next start");
	await second.settle();
	assert.deepEqual((await shared.read()).tasks.map(({ status }) => status), ["fired", "fired"]);
});
