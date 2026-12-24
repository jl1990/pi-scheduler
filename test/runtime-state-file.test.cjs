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
function clock() {
	const state = { offset: 0 };
	state.Date = class extends Date {
		constructor(...args) { super(...(args.length ? args : [Date.now() + state.offset])); }
		static now() { return Date.now() + state.offset; }
	};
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

// The Pi that runs a command holds its lock, so another one waits for it.
for (const back of [0, 1, 30]) test(`a command of a state restored ${back} revisions back is not run while another Pi runs it`, async (t) => {
	const runs = [];
	const shared = await sharedState(t, { revision: 40, tasks: [makeTask({ action: "shell", command: "slow", scope: "global", due: -1000 })] });
	const backup = await shared.read();
	const release = await shared.store.tryLockCommand(backup.tasks[0].id);
	const claim = () => shared.store.transact((tasks) => {
		core.markScheduledTaskRunning(tasks, tasks[0].id, new Date(), { runOwner: { pid: process.ppid, attemptId: "other" } });
	});
	await claim();
	const h = await shared.open({ exec: async () => { runs.push("slow"); return { code: 0, stdout: "", stderr: "" }; } });
	await h.start();
	await shared.write({ ...backup, revision: (await shared.read()).revision - back });
	await h.refresh();
	await sleep(50);
	await claim();
	await release();
	await h.refresh();
	await h.settle();
	assert.deepEqual(runs, []);
	assert.equal((await shared.read()).tasks[0].runOwner.attemptId, "other");
});

test("a new command does not wait after the state file was deleted", async (t) => {
	const runs = [];
	const shared = await sharedState(t, { revision: 40 });
	const h = await shared.open({ exec: async (_shell, [, command]) => { runs.push(command); return { code: 0, stdout: "", stderr: "" }; } });
	await h.start();
	await fs.rm(shared.file);
	await h.call("schedule_task", { action: "shell", command: "new", schedule: "0.05s" });
	await until(() => runs.length > 0, "run");
	assert.deepEqual(runs, ["new"]);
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

test("restoring a pending wake held across /reload only starts one turn", async (t) => {
	const shared = await sharedState(t, { tasks: [makeTask({ action: "prompt", prompt: "wake", due: -1000 })] });
	const first = await shared.open();
	first.context.isIdle = () => false;
	await first.start();
	await until(async () => (await shared.read()).pendingWakes.length === 1, "wake held");
	await first.settle();
	const backup = await shared.read();
	await first.stop("reload");

	const next = await shared.open();
	let idle = false;
	next.context.isIdle = () => idle;
	await next.start("reload");
	const owner = (await shared.read()).pendingWakes[0].instanceId;
	assert.notEqual(owner, backup.pendingWakes[0].instanceId);
	await shared.write(backup);
	await next.refresh();
	assert.equal((await shared.read()).pendingWakes[0].instanceId, owner, "the new instance reclaimed the wake");
	idle = true;
	await next.events.agent_settled({}, next.context);
	await until(async () => !(await shared.read()).pendingWakes.length, "wake sent");
	await next.settle();
	await next.events.agent_settled({}, next.context);
	await sleep(20);
	assert.equal(next.turns().length, 1);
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
