"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { writeFileSync } = require("node:fs");
const { liveAttempts } = require("../extensions/scheduler/scheduler-coordination.cjs");
const { iso, makeCron, makeTask, runtime, sleep } = require("./helpers/lifecycle-runtime.cjs");

const MAX_TIMER_DELAY_MS = 2_147_483_647;

// Expiry deadlines are set before the session starts, so they need room for a
// slow runner: a deadline that passes during start-up expires the task before
// any timer is armed. Due timers in these tests are an hour out.
const EXPIRY_MS = 500;
const isExpiryTimer = (timer) => timer.delay <= EXPIRY_MS;

test("a one-shot due far in the future is armed at the maximum delay and re-armed instead of fired early", async () => {
	const task = makeTask({ due: 30 * 24 * 3600 * 1000 });
	const x = await runtime({ tasks: [task] });
	try {
		await x.h.start();
		const [timer] = x.live();
		assert.equal(timer.delay, MAX_TIMER_DELAY_MS);
		await x.fire(timer);
		assert.equal(x.live().length, 1, "the early wake-up must arm another timer");
		assert.equal(x.live()[0].delay, MAX_TIMER_DELAY_MS);
		assert.deepEqual(x.scheduled(), []);
		assert.equal((await x.h.tasks())[0].runCount, 0);
	} finally { await x.h.close(); }
});

test("tasks that cannot run in this session are never armed", async (t) => {
	const eligible = makeTask({ due: 3_600_000, message: "eligible" });
	const disabled = makeTask({ due: 3_600_000, enabled: false });
	const stopping = makeTask({ due: 3_600_000 });
	stopping.runOwner = { pid: process.pid, attemptId: "stopping", stopRequested: true };
	liveAttempts.set("stopping", { revision: Infinity });
	t.after(() => liveAttempts.delete("stopping"));
	const foreign = makeTask({ due: 3_600_000, scope: "session", sessionFile: "/elsewhere.jsonl" });
	const garbage = makeTask({ due: 3_600_000 });
	garbage.nextRun = garbage.dueAt = "not-a-date";
	const x = await runtime({ tasks: [eligible, disabled, stopping, foreign, garbage] });
	try {
		await x.h.start();
		assert.equal(x.live().length, 1);
	} finally { await x.h.close(); }
});

test("a cron task is armed with croner and only runs when its persisted occurrence is due", async () => {
	const future = makeCron({ due: 3_600_000, message: "later" });
	const x = await runtime({ tasks: [future] });
	try {
		await x.h.start();
		assert.equal(x.liveCrons().length, 1);
		assert.equal(x.crons[0].schedule, "*/5 * * * *");
		x.crons[0].callback();
		await x.h.settle();
		assert.deepEqual(x.scheduled(), [], "a tick before the persisted next run must not execute the task");
		assert.equal((await x.h.tasks())[0].runCount, 0);

		await x.edit((state) => { state.tasks[0].nextRun = state.tasks[0].dueAt = iso(-1000); });
		x.crons[0].callback();
		await x.h.settle();
		assert.deepEqual(x.scheduled(), ["🔔 later"]);
		assert.equal((await x.h.tasks())[0].runCount, 1);
	} finally { await x.h.close(); }
});

test("a cron schedule that cannot be constructed marks the persisted task failed", async () => {
	const x = await runtime({
		tasks: [makeCron({ due: 3_600_000 })], ui: true,
		throwingCron: () => { throw new Error("cron initialization failed"); },
	});
	try {
		await x.h.start();
		await x.h.settle();
		const [task] = await x.h.tasks();
		assert.equal(task.status, "failed");
		assert.equal(task.enabled, false);
		assert.equal(task.lastStatus, "error");
		assert.equal(task.lastError, "cron initialization failed");
		assert.deepEqual(x.notes.filter(([, level]) => level === "error"), []);
	} finally { await x.h.close(); }
});

test("a cron task deleted before its failure is persisted does not resurrect or report an error", async () => {
	const x = await runtime({
		tasks: [makeCron({ due: 3_600_000 })], ui: true,
		throwingCron: () => {
			writeFileSync(x.h.stateFile, JSON.stringify({ version: 1, tasks: [] }));
			throw new Error("cron initialization failed");
		},
	});
	try {
		await x.h.start();
		await x.h.settle();
		assert.deepEqual(await x.h.tasks(), []);
		assert.deepEqual(x.notes, []);
	} finally { await x.h.close(); }
});

test("rearming stops the previous cron, timeout and expiry handles", async () => {
	const cron = makeCron({ due: 3_600_000, message: "cron" });
	const once = makeTask({ due: 3_600_000, expiresIn: "2h", message: "once" });
	const x = await runtime({ tasks: [cron, once] });
	try {
		await x.h.start();
		const before = x.live();
		assert.equal(before.length, 2, "one fire timer and one expiry timer");
		assert.equal(x.liveCrons().length, 1);
		await x.h.call("schedule_task", { action: "notify", message: "new", type: "once", schedule: "2h", scope: "global" });
		assert.ok(before.every((timer) => timer.cleared), "old timeout and expiry handles must be cleared");
		assert.equal(x.crons[0].stopped, true);
		assert.equal(x.liveCrons().length, 1, "the cron is re-created exactly once");
	} finally { await x.h.close(); }
});

test("a pending task expires when its expiry timer fires and no longer runs", async () => {
	const task = makeTask({ due: 3_600_000 });
	task.expiresAt = iso(EXPIRY_MS);
	const x = await runtime({ tasks: [task] });
	try {
		await x.h.start();
		const expiry = x.live().find(isExpiryTimer);
		assert.ok(expiry, "an expiry timer is armed");
		await sleep(EXPIRY_MS + 50);
		await x.fire(expiry);
		const [expired] = await x.h.tasks();
		assert.equal(expired.status, "expired");
		assert.equal(expired.enabled, false);
		assert.equal(x.live().length, 0, "the expired task is no longer armed");
	} finally { await x.h.close(); }
});

test("stale timers from a finished session do nothing", async () => {
	const once = makeTask({ due: 3_600_000 });
	once.expiresAt = iso(EXPIRY_MS);
	const cron = makeCron({ due: -1000 });
	const x = await runtime({ tasks: [once, cron] });
	try {
		await x.h.start();
		const timers = x.live();
		const cronCallback = x.crons[0].callback;
		await x.h.events.session_shutdown({}, x.h.context);
		await sleep(EXPIRY_MS + 50);
		for (const timer of timers) await x.fire(timer);
		cronCallback();
		await x.h.settle();
		const tasks = await x.h.tasks();
		assert.deepEqual(tasks.map((task) => task.status), ["pending", "pending"]);
		assert.deepEqual(x.scheduled(), []);
	} finally { await x.h.close(); }
});

test("an expiry that fires as the session ends leaves the task alone", async () => {
	const task = makeTask({ due: 3_600_000 });
	task.expiresAt = iso(EXPIRY_MS);
	const x = await runtime({ tasks: [task] });
	try {
		await x.h.start();
		const expiry = x.live().find(isExpiryTimer);
		assert.ok(expiry, "an expiry timer is armed");
		await sleep(EXPIRY_MS + 50);
		x.hook = { at: x.txCount + 1, before: () => x.h.events.session_shutdown({}, x.h.context) };
		await x.fire(expiry);
		assert.equal((await x.h.tasks())[0].status, "pending");
	} finally { await x.h.close(); }
});

test("late callbacks cannot detach the next session's timers for the same task", async () => {
	const task = makeTask({ due: 3_600_000, expiresIn: "2h" });
	const x = await runtime({ tasks: [task] });
	try {
		await x.h.start();
		const previous = x.live();
		await x.h.events.session_shutdown({}, x.h.context);
		await x.h.start();
		assert.equal(x.live().length, 2);
		for (const timer of previous) await x.fire(timer);
		await x.h.events.session_shutdown({}, x.h.context);
		assert.equal(x.live().length, 0);
	} finally { await x.h.close(); }
});

test("rearming a long delay preserves the independent expiry deadline", async () => {
	const task = makeTask({ due: MAX_TIMER_DELAY_MS + 60_000 });
	task.expiresAt = iso(MAX_TIMER_DELAY_MS + 120_000);
	const x = await runtime({ tasks: [task] });
	try {
		await x.h.start();
		const [rearm] = x.live();
		assert.equal(x.live().length, 2);
		await x.fire(rearm);
		assert.equal(x.live().length, 2);
		assert.equal((await x.h.tasks())[0].status, "pending");
		await x.h.events.session_shutdown({}, x.h.context);
		assert.equal(x.live().length, 0);
	} finally { await x.h.close(); }
});
