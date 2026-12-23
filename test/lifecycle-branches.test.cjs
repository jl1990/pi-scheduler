"use strict";

// Behavior tests for the session lifecycle and background work of the scheduler
// extension: timers, state refresh, cron catch-up, claim rules and shutdown.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { writeFileSync } = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const core = require("../extensions/scheduler/scheduler-core.cjs");
const { liveAttempts } = require("../extensions/scheduler/scheduler-coordination.cjs");
const { harness, until } = require("./helpers/runtime-harness.cjs");

const ROOT = path.resolve(__dirname, "..");
const realRequire = createRequire(path.join(ROOT, "extensions/scheduler/index.ts"));
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const DEAD_PID = 2147483647;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const iso = (offsetMs) => new Date(Date.now() + offsetMs).toISOString();
const ok = async () => ({ code: 0, stdout: "", stderr: "" });
// Expiry deadlines are set before the session starts, so they need room for a
// slow runner: a deadline that passes during start-up expires the task before
// any timer is armed. Due timers in these tests are an hour out.
const EXPIRY_MS = 500;
const isExpiryTimer = (timer) => timer.delay <= EXPIRY_MS;

function deferred() {
	let resolve, reject;
	const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

function makeTask(extra = {}) {
	const { due, ...input } = extra;
	const task = core.createScheduledTask({
		action: "notify", message: "hi", type: "once", schedule: "1h", scope: "global", ...input,
	}, new Date());
	if (due !== undefined) task.nextRun = task.dueAt = iso(due);
	return task;
}

function makeCron(extra = {}) {
	return makeTask({ type: "cron", schedule: "*/5 * * * *", due: -12 * 60_000, ...extra });
}

function makeRunning(extra = {}, pid = DEAD_PID) {
	const now = new Date();
	const task = makeTask({ action: "shell", command: "check", due: -1000, ...extra });
	core.markScheduledTaskRunning([task], task.id, now, { runOwner: { pid, attemptId: `attempt-${task.id}` } });
	return task;
}

// A runtime whose timers, intervals, Cron and store can be steered by the test.
async function runtime({ tasks = [], exec = ok, ui = false, throwingCron, overrides = {} } = {}) {
	const x = {
		timers: [], intervals: [], crons: [], errors: [], notes: [], widgets: [], statuses: [],
		txCount: 0, failWrites: false, failReads: false, reads: 0, hook: undefined, afterSelect: undefined,
		staleRevisions: false, failure: () => new Error("store unavailable"), intervalHandle: () => ({ unref() {} }),
	};
	const CronStub = class {
		constructor(schedule, callback) {
			if (throwingCron) throwingCron(schedule);
			this.record = { schedule, callback, stopped: false };
			x.crons.push(this.record);
		}
		stop() { this.record.stopped = true; }
	};
	x.h = await harness(ROOT, exec, {
		require: (id) => {
			const module = realRequire(id);
			if (id === "./task-store.cjs") {
				return {
					createTaskStore: (options) => {
						const store = module.createTaskStore(options);
						return {
							...store,
							read: async () => {
								x.reads++;
								if (x.failReads) throw x.failure();
								return store.read();
							},
							transact: async (mutator) => {
								const n = ++x.txCount;
								if (x.failWrites) throw x.failure();
								const hook = x.hook?.at === n ? x.hook : undefined;
								if (hook) x.hook = undefined;
								await hook?.before?.();
								const transaction = await store.transact(mutator);
								await hook?.after?.();
								return x.staleRevisions ? { ...transaction, revision: 0 } : transaction;
							},
						};
					},
				};
			}
			if (id === "./scheduler-core.cjs") {
				return {
					...module,
					selectCatchUpCronTasks: (...args) => {
						const selected = module.selectCatchUpCronTasks(...args);
						const hook = x.afterSelect;
						x.afterSelect = undefined;
						hook?.();
						return selected;
					},
				};
			}
			return module;
		},
		setTimeout: (callback, delay) => {
			const timer = { callback, delay, cleared: false, fired: false };
			x.timers.push(timer);
			return timer;
		},
		clearTimeout: (timer) => { if (timer) timer.cleared = true; },
		setInterval: (callback, delay) => {
			x.intervals.push({ callback, delay });
			return x.intervalHandle(delay);
		},
		clearInterval: () => {},
		Cron: CronStub,
		console: { ...console, error: (message) => x.errors.push(String(message)) },
		...overrides,
	});
	const h = x.h;
	if (tasks.length) writeFileSync(h.stateFile, JSON.stringify({ version: 1, tasks }));
	if (ui) {
		h.context.hasUI = true;
		h.context.ui = {
			notify: (message, level) => x.notes.push([message, level]),
			// Records the rendered lines of component widgets (undefined when cleared).
			setWidget: (key, content) => x.widgets.push(content && content({ requestRender() {} }, {}).render(200)),
			setStatus: (key, value) => x.statuses.push(value),
		};
	}
	x.live = () => x.timers.filter((timer) => !timer.cleared && !timer.fired);
	x.liveCrons = () => x.crons.filter((cron) => !cron.stopped);
	x.fire = async (timer) => { timer.fired = true; timer.callback(); await h.settle(); };
	x.refresh = async () => {
		const tick = x.intervals.findLast((interval) => interval.delay === 5000);
		await tick.callback();
		await h.settle();
	};
	x.edit = async (mutate) => {
		const state = JSON.parse(await fs.readFile(h.stateFile, "utf8"));
		mutate(state);
		await fs.writeFile(h.stateFile, JSON.stringify(state));
	};
	x.scheduled = () => h.messages.filter(({ message }) => message.customType === "scheduled-task").map(({ message }) => message.content);
	return x;
}

// ---------------------------------------------------------------------------
// Timers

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

// ---------------------------------------------------------------------------
// Background errors

test("background failures are shown in the UI while the session is active", async () => {
	const x = await runtime({ tasks: [makeTask({ due: -1000 })], ui: true });
	try {
		await x.h.start();
		const [timer] = x.live();
		x.failWrites = true;
		await x.fire(timer);
		const failure = x.notes.find(([message]) => /failed: store unavailable/.test(message));
		assert.ok(failure, "the error reaches the UI");
		assert.equal(failure[1], "error");
		assert.deepEqual(x.errors, []);
	} finally { await x.h.close(); }
});

test("background failures without a UI go to the console, and the next refresh re-arms the task", async () => {
	const task = makeTask({ due: -1000, message: "retry me" });
	const x = await runtime({ tasks: [task] });
	try {
		await x.h.start();
		x.failWrites = true;
		const [timer] = x.live();
		await x.fire(timer);
		assert.match(x.errors.join("\n"), new RegExp(`Scheduled task ${task.id} failed: store unavailable`));
		assert.equal(x.live().length, 0);

		x.failWrites = false;
		await x.refresh();
		assert.equal(x.live().length, 1, "a successful refresh retries detached work even with an unchanged revision");
		await x.fire(x.live()[0]);
		assert.deepEqual(x.scheduled(), ["🔔 retry me"]);
		assert.equal((await x.h.tasks())[0].status, "fired");
	} finally { await x.h.close(); }
});

test("background failures after the session changed go to the console even with a UI", async () => {
	const task = makeTask({ due: -1000 });
	const x = await runtime({ tasks: [task], ui: true });
	try {
		await x.h.start();
		const [timer] = x.live();
		x.hook = {
			at: x.txCount + 1,
			before: async () => {
				await x.h.events.session_shutdown({}, x.h.context);
				x.failWrites = true;
				throw new Error("store unavailable");
			},
		};
		await x.fire(timer);
		assert.match(x.errors.join("\n"), /failed: store unavailable/);
		assert.deepEqual(x.notes.filter(([message]) => /failed/.test(message)), []);
	} finally { await x.h.close(); }
});

test("an attempt whose failure could not be saved is recovered by the next refresh", async () => {
	const task = makeTask({ action: "notify", due: -1000 });
	const x = await runtime({ tasks: [task], ui: true });
	x.h.context.ui.notify = (message, level) => {
		x.notes.push([message, level]);
		if (level === "info") {
			x.failWrites = true;
			throw new Error("ui exploded");
		}
	};
	try {
		await x.h.start();
		await x.fire(x.live()[0]);
		let [stuck] = await x.h.tasks();
		assert.equal(stuck.status, "running", "the claim was saved but its outcome could not be");
		assert.match(x.notes.at(-1)[0], /failed: store unavailable/);

		x.failWrites = false;
		await x.refresh();
		[stuck] = await x.h.tasks();
		assert.notEqual(stuck.status, "running");
		assert.equal(stuck.runOwner, undefined);
		assert.equal(stuck.lastError, "Scheduled task was interrupted before completion");
		assert.equal(stuck.history.at(-1).outcome.status, "interrupted");
		await x.refresh();
		assert.equal((await x.h.tasks())[0].history.length, 1, "recovery happens once");
	} finally { await x.h.close(); }
});

// ---------------------------------------------------------------------------
// State refresh

test("the refresh loop reports failures in the UI and stays silent without one", async () => {
	const withUi = await runtime({ ui: true });
	try {
		await withUi.h.start();
		withUi.failReads = true;
		await withUi.refresh();
		assert.deepEqual(withUi.notes.at(-1), ["Scheduler state refresh failed: store unavailable", "error"]);
	} finally { await withUi.h.close(); }

	const headless = await runtime();
	try {
		await headless.h.start();
		headless.failReads = true;
		await headless.refresh();
		assert.deepEqual(headless.errors, []);
	} finally { await headless.h.close(); }
});

test("a refresh after shutdown does not touch the store", async () => {
	const x = await runtime();
	try {
		await x.h.start();
		await x.h.events.session_shutdown({}, x.h.context);
		const reads = x.reads;
		await x.refresh();
		assert.equal(x.reads, reads);
	} finally { await x.h.close(); }
});

test("a refresh arms tasks created by another process", async () => {
	const x = await runtime();
	try {
		await x.h.start();
		assert.equal(x.live().length, 0);
		await x.edit((state) => {
			state.revision = 50;
			state.tasks.push(makeTask({ due: 3_600_000, message: "external" }));
		});
		await x.refresh();
		assert.equal(x.live().length, 1);
		await x.refresh();
		assert.equal(x.live().length, 1, "an unchanged revision is not rearmed");
	} finally { await x.h.close(); }
});

test("a revision older than the installed snapshot is not installed", async () => {
	const x = await runtime();
	try {
		await x.h.start();
		x.staleRevisions = true;
		await x.h.call("schedule_task", { action: "notify", message: "stale", type: "once", schedule: "1h", scope: "global" });
		assert.equal(x.live().length, 0, "the stale snapshot must not be armed");
		x.staleRevisions = false;
		await x.h.call("schedule_task", { action: "notify", message: "fresh", type: "once", schedule: "1h", scope: "global" });
		assert.equal(x.live().length, 2);
	} finally { await x.h.close(); }
});

test("installing a newer snapshot aborts a running shell that was disabled elsewhere", async () => {
	const task = makeTask({ action: "shell", command: "long", due: -1000 });
	const gate = deferred();
	let signal;
	const x = await runtime({
		tasks: [task],
		exec: (_cmd, _args, options) => { signal = options.signal; return gate.promise; },
	});
	try {
		await x.h.start();
		x.timers[0].fired = true;
		x.timers[0].callback();
		await until(() => signal, "command started");
		assert.equal(signal.aborted, false);
		await x.edit((state) => {
			state.revision = 99;
			state.tasks[0].enabled = false;
		});
		// The running command keeps the harness busy, so tick without draining.
		await x.intervals.findLast((interval) => interval.delay === 5000).callback();
		assert.equal(signal.aborted, true);
		gate.resolve({ code: 0, stdout: "", stderr: "", killed: false });
	} finally { await x.h.close(); }
});

// ---------------------------------------------------------------------------
// Catch-up of missed cron runs

test("missed cron runs are caught up at session start, announced in the UI and fired for the missed occurrence", async () => {
	const task = makeCron({ message: "missed" });
	const missed = task.nextRun;
	const x = await runtime({ tasks: [task], ui: true });
	try {
		await x.h.start();
		await x.h.settle();
		assert.ok(x.notes.some(([message, level]) => level === "info"
			&& message === "Catching up 1 missed cron task(s) (window 24h, limit 5)"));
		assert.deepEqual(x.scheduled(), ["🔔 missed"]);
		const [persisted] = await x.h.tasks();
		assert.equal(persisted.runCount, 1);
		assert.equal(persisted.status, "pending", "a recurring task stays armed");
		assert.ok(Date.parse(persisted.nextRun) > Date.now());
		assert.ok(Date.parse(persisted.history[0].startedAt ?? persisted.startedAt ?? iso(0)) >= Date.parse(missed));
	} finally { await x.h.close(); }
});

test("catch-up without a UI fires silently and does nothing when no cron run was missed", async () => {
	const missed = await runtime({ tasks: [makeCron({ message: "quiet" })] });
	try {
		await missed.h.start();
		await missed.h.settle();
		assert.deepEqual(missed.scheduled(), ["🔔 quiet"]);
	} finally { await missed.h.close(); }

	const none = await runtime({ tasks: [makeCron({ due: 3_600_000 })], ui: true });
	try {
		await none.h.start();
		await none.h.settle();
		assert.deepEqual(none.scheduled(), []);
		assert.deepEqual(none.notes.filter(([message]) => /Catching up/.test(message)), []);
	} finally { await none.h.close(); }
});

test("catch-up does nothing when the session ends while missed runs are being selected", async () => {
	const x = await runtime({ tasks: [makeCron()], ui: true });
	x.afterSelect = () => { x.h.events.session_shutdown({}, x.h.context); };
	try {
		await x.h.start();
		await x.h.settle();
		assert.deepEqual(x.notes.filter(([message]) => /Catching up/.test(message)), []);
		assert.deepEqual(x.scheduled(), []);
		assert.equal((await x.h.tasks())[0].runCount, 0);
	} finally { await x.h.close(); }
});

test("a catch-up occurrence is not fired when another process already moved the task's next run", async () => {
	const x = await runtime({ tasks: [makeCron({ message: "raced" })] });
	x.hook = {
		at: 2,
		before: () => x.edit((state) => {
			state.tasks[0].nextRun = state.tasks[0].dueAt = iso(-60_000);
		}),
	};
	try {
		await x.h.start();
		await x.h.settle();
		assert.deepEqual(x.scheduled(), []);
		assert.equal((await x.h.tasks())[0].runCount, 0);
	} finally { await x.h.close(); }
});

test("a session change right after claiming a catch-up run puts the task back and stops further catch-up", async () => {
	const first = makeCron({ message: "first", due: -12 * 60_000 });
	const second = makeCron({ message: "second", due: -22 * 60_000 });
	const x = await runtime({ tasks: [first, second], ui: true });
	x.hook = { at: 2, after: () => x.h.events.session_shutdown({}, x.h.context) };
	try {
		await x.h.start();
		await x.h.settle();
		const tasks = await x.h.tasks();
		const claimed = tasks.find((task) => task.id === first.id);
		assert.equal(claimed.status, "pending");
		assert.equal(claimed.lastStatus, "error");
		assert.equal(claimed.lastError, "Scheduled task start was cancelled because the Pi session changed");
		assert.equal(claimed.runOwner, undefined);
		assert.equal(claimed.startedAt, undefined);
		assert.equal(claimed.runCount, 0);
		const other = tasks.find((task) => task.id === second.id);
		assert.equal(other.runCount, 0);
		assert.equal(other.lastError, undefined);
		assert.deepEqual(x.scheduled(), []);
	} finally { await x.h.close(); }
});

// ---------------------------------------------------------------------------
// fireTask claim rules

const CLAIM_REFUSALS = {
	"was removed": (state) => { state.tasks = []; },
	"was disabled": (state) => { state.tasks[0].enabled = false; },
	"is no longer pending": (state) => { state.tasks[0].status = "cancelled"; },
	"has a stop request": (state) => { state.tasks[0].runOwner = { pid: process.pid, attemptId: "x", stopRequested: true }; },
	"moved to another session": (state) => {
		state.tasks[0].scope = "session";
		state.tasks[0].sessionFile = "/elsewhere.jsonl";
	},
	"is not due yet": (state) => { state.tasks[0].nextRun = state.tasks[0].dueAt = iso(3_600_000); },
};

for (const [reason, mutate] of Object.entries(CLAIM_REFUSALS)) {
	test(`a due timer does not run a task that ${reason}`, async () => {
		const x = await runtime({ tasks: [makeTask({ due: -1000, message: "must not run" })] });
		try {
			await x.h.start();
			const [timer] = x.live();
			await x.edit(mutate);
			await x.fire(timer);
			assert.deepEqual(x.scheduled(), []);
			const tasks = await x.h.tasks();
			assert.ok(tasks.every((task) => task.runCount === 0));
			assert.ok(tasks.every((task) => task.status !== "running" && task.status !== "fired"));
		} finally { await x.h.close(); }
	});
}

test("a task that reached its expiry before it could be claimed expires instead of running", async () => {
	const task = makeTask({ due: -1000, message: "too late" });
	task.expiresAt = iso(150);
	const x = await runtime({ tasks: [task] });
	try {
		await x.h.start();
		const fireTimer = x.live().find((timer) => timer.delay === 0);
		await sleep(200);
		await x.fire(fireTimer);
		assert.deepEqual(x.scheduled(), []);
		const [expired] = await x.h.tasks();
		assert.equal(expired.status, "expired");
		assert.equal(expired.runCount, 0);
	} finally { await x.h.close(); }
});

test("a claimed notify task whose session ended is returned to pending without running", async () => {
	const x = await runtime({ tasks: [makeTask({ due: -1000, message: "never shown" })], ui: true });
	try {
		await x.h.start();
		const [timer] = x.live();
		x.hook = { at: x.txCount + 1, after: () => x.h.events.session_shutdown({}, x.h.context) };
		await x.fire(timer);
		const [task] = await x.h.tasks();
		assert.equal(task.status, "pending");
		assert.equal(task.lastStatus, "error");
		assert.equal(task.lastError, "Scheduled task start was cancelled because the Pi session changed");
		assert.equal(task.runOwner, undefined);
		assert.equal(task.startedAt, undefined);
		assert.deepEqual(x.scheduled(), []);
		assert.deepEqual(x.notes.filter(([message]) => /never shown/.test(message)), []);
	} finally { await x.h.close(); }
});

test("a claimed shell task that was stopped while its session ended is completed without running", async () => {
	let ran = 0;
	const x = await runtime({
		tasks: [makeTask({ action: "shell", command: "danger", due: -1000 })],
		exec: async () => { ran++; return { code: 0, stdout: "", stderr: "" }; },
	});
	try {
		await x.h.start();
		const [timer] = x.live();
		x.hook = {
			at: x.txCount + 1,
			after: async () => {
				await x.edit((state) => { state.tasks[0].enabled = false; });
				await x.h.events.session_shutdown({}, x.h.context);
			},
		};
		await x.fire(timer);
		assert.equal(ran, 0);
		const [task] = await x.h.tasks();
		assert.equal(task.runOwner, undefined);
		assert.notEqual(task.status, "running");
		assert.equal(task.history.length, 1);
		assert.equal(task.history[0].wakeDisposition, "not-requested");
		assert.deepEqual(x.scheduled(), []);
	} finally { await x.h.close(); }
});

// ---------------------------------------------------------------------------
// fireTask failure reporting

test("a failing action is recorded and published as a warning message with a UI notification", async () => {
	const task = makeTask({ due: -1000, message: "boom" });
	const x = await runtime({ tasks: [task], ui: true });
	x.h.context.ui.notify = (message, level) => {
		x.notes.push([message, level]);
		if (level === "info") throw new Error("ui exploded");
	};
	try {
		await x.h.start();
		await x.fire(x.live()[0]);
		const [failed] = await x.h.tasks();
		assert.equal(failed.status, "failed");
		assert.equal(failed.lastError, "ui exploded");
		assert.deepEqual(x.scheduled(), [`⚠️ Scheduled task ${task.id} failed: ui exploded`]);
		assert.deepEqual(x.notes.at(-1), [`Scheduled task ${task.id} failed: ui exploded`, "error"]);
	} finally { await x.h.close(); }
});

test("a failing command without a UI is still published as a message", async () => {
	const task = makeTask({ action: "shell", command: "bad", due: -1000 });
	const x = await runtime({ tasks: [task], exec: async () => { throw new Error("spawn failed"); } });
	try {
		await x.h.start();
		await x.fire(x.live()[0]);
		assert.deepEqual(x.scheduled(), [`⚠️ Scheduled task ${task.id} failed: spawn failed`]);
		assert.equal((await x.h.tasks())[0].lastError, "spawn failed");
	} finally { await x.h.close(); }
});

test("the failure of a command that was edited while running is not published for the replacement", async () => {
	const task = makeTask({ action: "shell", command: "old", due: -1000 });
	const gate = deferred();
	let started = false;
	const x = await runtime({ tasks: [task], exec: () => { started = true; return gate.promise; } });
	try {
		await x.h.start();
		x.live()[0].fired = true;
		x.timers[0].callback();
		await until(() => started, "command started");
		await x.h.call("manage_scheduled_task", { action: "update", id: task.id, command: "replacement", schedule: "1h" });
		gate.reject(new Error("old command crashed"));
		await x.h.settle();
		assert.deepEqual(x.scheduled(), []);
		const [persisted] = await x.h.tasks();
		assert.equal(persisted.command, "replacement");
		assert.notEqual(persisted.status, "running");
	} finally { await x.h.close(); }
});

// ---------------------------------------------------------------------------
// session_start / session_shutdown

test("session start tells the user about tasks that were interrupted before completion", async () => {
	const interrupted = makeRunning({ type: "interval", schedule: "1h" });
	const x = await runtime({ tasks: [interrupted], ui: true });
	try {
		await x.h.start();
		assert.deepEqual(x.notes.find(([, level]) => level === "warning"), [
			"Recovered 1 task(s) interrupted before completion; recurring tasks were rescheduled", "warning",
		]);
		const [task] = await x.h.tasks();
		assert.equal(task.runOwner, undefined);
		assert.equal(task.status, "pending");
		assert.ok(x.widgets.some((lines) => lines?.[0] === "⏰ 1 scheduled ▾"));
	} finally { await x.h.close(); }
});

test("recovering without a UI is silent", async () => {
	const x = await runtime({ tasks: [makeRunning({ type: "interval", schedule: "1h" })] });
	try {
		await x.h.start();
		assert.deepEqual(x.notes, []);
		assert.equal((await x.h.tasks())[0].runOwner, undefined);
	} finally { await x.h.close(); }
});

test("a session that ends during start-up never arms timers or the refresh loop", async () => {
	const x = await runtime({ tasks: [makeTask({ due: 3_600_000 })], ui: true });
	x.hook = { at: 1, before: () => x.h.events.session_shutdown({}, x.h.context) };
	try {
		await x.h.start();
		assert.equal(x.live().length, 0);
		assert.equal(x.intervals.length, 0);
	} finally { await x.h.close(); }
});

test("shutdown clears the widget, stops timers and the refresh loop", async () => {
	const x = await runtime({ tasks: [makeTask({ due: 3_600_000, message: "pending" })], ui: true });
	try {
		await x.h.start();
		assert.equal(x.widgets.at(-1)[0], "⏰ 1 scheduled ▾");
		const timer = x.live()[0];
		await x.h.events.session_shutdown({}, x.h.context);
		assert.equal(x.widgets.at(-1), undefined);
		assert.deepEqual(x.statuses, [], "the count lives in the widget, not the footer");
		assert.equal(timer.cleared, true);
	} finally { await x.h.close(); }

	const headless = await runtime();
	try {
		await headless.h.start();
		await headless.h.events.session_shutdown({}, headless.h.context);
		assert.deepEqual(headless.statuses, []);
	} finally { await headless.h.close(); }
});

async function heldWakeRuntime(options = {}) {
	let idle = false;
	const x = await runtime({ tasks: [makeTask({ action: "prompt", prompt: "wake up", due: -1000 })], ...options });
	x.h.context.isIdle = () => idle;
	await x.h.start();
	await x.fire(x.live()[0]);
	return x;
}

test("shutdown marks wakes that were still held as session-suppressed", async () => {
	const x = await heldWakeRuntime();
	try {
		assert.equal((await x.h.tasks())[0].history[0].wakeDisposition, "pending");
		await x.h.events.session_shutdown({}, x.h.context);
		const [task] = await x.h.tasks();
		assert.equal(task.history[0].wakeDisposition, "session-suppressed");
		assert.equal(task.result.wakeDisposition, "session-suppressed");
		assert.deepEqual(x.errors, []);
		assert.equal(x.h.wakes.length, 0);
	} finally { await x.h.close(); }
});

test("shutdown reports, but survives, a failure to persist suppressed wakes", async () => {
	const x = await heldWakeRuntime();
	try {
		x.failWrites = true;
		await x.h.events.session_shutdown({}, x.h.context);
		assert.deepEqual(x.errors, ["Failed to mark held scheduled wakes suppressed on shutdown: store unavailable"]);
	} finally { await x.h.close(); }
});

// ---------------------------------------------------------------------------
// Widget

test("the widget lists upcoming tasks and can be switched off and on", async () => {
	const task = makeTask({ due: 3_600_000, name: "Nightly" });
	task.lastStatus = "success";
	task.runCount = 3;
	const x = await runtime({ tasks: [task], ui: true });
	try {
		await x.h.start();
		const lines = x.widgets.findLast((value) => value);
		assert.equal(lines[0], "⏰ 1 scheduled ▾");
		assert.match(lines[1], /Nightly notify\/once in .* runs=3 last=success/);

		await x.h.commands["schedule-widget"].handler("off", x.h.context);
		assert.equal(x.widgets.at(-1), undefined);
		await x.h.commands["schedule-widget"].handler("on", x.h.context);
		assert.match(x.widgets.at(-1)[1], /Nightly/);
	} finally { await x.h.close(); }
});

test("the widget is cleared when nothing is scheduled", async () => {
	const x = await runtime({ ui: true });
	try {
		await x.h.start();
		assert.equal(x.widgets.at(-1), undefined);
		assert.deepEqual(x.statuses, []);
	} finally { await x.h.close(); }
});

test("a widget tick survives a closed UI and does nothing after the session ends", async () => {
	const x = await runtime({ tasks: [makeTask({ due: 3_600_000 })], ui: true });
	try {
		await x.h.start();
		const tick = x.intervals.find((interval) => interval.delay === 1000);
		await sleep(1100);
		x.h.context.ui.setWidget = () => { throw new Error("UI is closed"); };
		await tick.callback();
		await x.h.settle();

		const calls = [];
		x.h.context.ui.setWidget = (_key, lines) => calls.push(lines);
		await x.h.events.session_shutdown({}, x.h.context);
		calls.length = 0;
		await sleep(1100);
		await tick.callback();
		assert.deepEqual(calls, []);
	} finally { await x.h.close(); }
});

test("timer handles that cannot be unref'd are tolerated", async () => {
	const missing = await runtime({ tasks: [makeTask({ due: 3_600_000 })], ui: true });
	missing.intervalHandle = () => undefined;
	try {
		await missing.h.start();
		await missing.h.events.session_shutdown({}, missing.h.context);
	} finally { await missing.h.close(); }

	const plain = await runtime({ ui: true });
	plain.intervalHandle = () => ({});
	try {
		await plain.h.start();
		await plain.h.events.session_shutdown({}, plain.h.context);
		await plain.h.start();
		await plain.h.start();
	} finally { await plain.h.close(); }
});

// ---------------------------------------------------------------------------
// Remaining lifecycle edges

test("errors that are not Error objects are still reported readably", async () => {
	const withUi = await runtime({ ui: true });
	try {
		await withUi.h.start();
		withUi.failReads = true;
		withUi.failure = () => "plain refresh failure";
		await withUi.refresh();
		assert.deepEqual(withUi.notes.at(-1), ["Scheduler state refresh failed: plain refresh failure", "error"]);
	} finally { await withUi.h.close(); }

	const task = makeTask({ due: -1000 });
	const background = await runtime({ tasks: [task] });
	try {
		await background.h.start();
		background.failWrites = true;
		background.failure = () => "plain background failure";
		await background.fire(background.live()[0]);
		assert.ok(background.errors.includes(`Scheduled task ${task.id} failed: plain background failure`));
	} finally { await background.h.close(); }
});

test("a refresh from a context Pi has already invalidated is a no-op", async () => {
	const x = await runtime();
	try {
		await x.h.start();
		const reads = x.reads;
		x.h.context.isIdle = () => { throw new Error("stale context"); };
		await x.refresh();
		assert.equal(x.reads, reads);
	} finally { await x.h.close(); }
});

test("a shell command is not started when the state no longer lists its attempt", async () => {
	let ran = 0;
	const x = await runtime({
		tasks: [makeTask({ action: "shell", command: "check", due: -1000 })],
		exec: async () => { ran++; return { code: 0, stdout: "", stderr: "" }; },
	});
	try {
		await x.h.start();
		const before = await x.h.tasks();
		x.hook = {
			at: x.txCount + 1,
			// A backup is restored right after the claim, and a refresh reads it.
			after: async () => {
				await x.edit((state) => { state.tasks = before; });
				await x.intervals.findLast((interval) => interval.delay === 5000).callback();
			},
		};
		await x.fire(x.live()[0]);
		assert.equal(ran, 0);
		assert.equal((await x.h.tasks())[0].status, "pending");
	} finally { await x.h.close(); }
});

test("nothing is cancelled or completed for an attempt another process already took over", async () => {
	const x = await runtime({ tasks: [makeTask({ due: -1000, message: "taken over" })] });
	try {
		await x.h.start();
		const [timer] = x.live();
		x.hook = {
			at: x.txCount + 1,
			after: async () => {
				await x.edit((state) => { delete state.tasks[0].runOwner; });
				await x.h.events.session_shutdown({}, x.h.context);
			},
		};
		await x.fire(timer);
		const [task] = await x.h.tasks();
		assert.equal(task.status, "running", "the foreign record is left untouched");
		assert.equal(task.lastError, undefined);
	} finally { await x.h.close(); }
});

test("a failure from an attempt that lost ownership is not recorded or published", async () => {
	const gate = deferred();
	let started = false;
	const x = await runtime({
		tasks: [makeTask({ action: "shell", command: "slow", due: -1000 })],
		exec: () => { started = true; return gate.promise; },
	});
	try {
		await x.h.start();
		x.timers[0].fired = true;
		x.timers[0].callback();
		await until(() => started, "command started");
		await x.edit((state) => { delete state.tasks[0].runOwner; state.tasks[0].status = "pending"; });
		gate.reject(new Error("late failure"));
		await x.h.settle();
		assert.deepEqual(x.scheduled(), []);
		const [task] = await x.h.tasks();
		assert.equal(task.status, "pending");
		assert.equal(task.lastError, undefined);
	} finally { await x.h.close(); }
});

test("shutdown cancels a wake drain that was waiting for the session to settle", async () => {
	const x = await heldWakeRuntime();
	try {
		x.h.context.isIdle = () => true;
		await x.h.events.agent_settled({}, x.h.context);
		const drain = x.live().find((timer) => timer.delay === 0);
		assert.ok(drain, "a drain is scheduled once the session is idle");
		await x.h.events.session_shutdown({}, x.h.context);
		assert.equal(drain.cleared, true);
		assert.equal(x.h.wakes.length, 0);
		assert.equal((await x.h.tasks())[0].history[0].wakeDisposition, "session-suppressed");
	} finally { await x.h.close(); }
});

test("tasks created after the session ended are saved but not armed", async () => {
	const x = await runtime();
	try {
		await x.h.start();
		await x.h.events.session_shutdown({}, x.h.context);
		await x.h.call("schedule_task", { action: "notify", message: "orphan", type: "once", schedule: "1h", scope: "global" });
		assert.equal(x.live().length, 0);
		assert.equal((await x.h.tasks()).length, 1);
	} finally { await x.h.close(); }
});

test("shutdown immediately after claiming a durable wake suppresses it before dispatch", async () => {
	const task = makeTask({ action: "prompt", prompt: "held" });
	const x = await runtime({ tasks: [task] });
	try {
		await x.edit(state => {
			state.pendingWakes = [{
				taskId: task.id, attemptId: "completed", pid: DEAD_PID,
				sessionFile: x.h.context.sessionManager.getSessionFile(), action: "prompt", content: "held", createdAt: iso(0),
			}];
		});
		x.hook = { at: 2, after: () => x.h.events.session_shutdown({}, x.h.context) };
		await x.h.start();
		assert.deepEqual(JSON.parse(await fs.readFile(x.h.stateFile, "utf8")).pendingWakes, []);
		assert.equal(x.live().length, 0);
		assert.equal(x.h.wakes.length, 0);
	} finally { await x.h.close(); }
});

test("a stale refresh cannot claim a wake after the session ends while waiting for the lock", async () => {
	const task = makeTask({ action: "prompt", prompt: "held" });
	const x = await runtime({ tasks: [task] });
	try {
		await x.h.start();
		await x.edit(state => {
			state.pendingWakes = [{
				taskId: task.id, attemptId: "completed", pid: DEAD_PID,
				sessionFile: x.h.context.sessionManager.getSessionFile(), action: "prompt", content: "held", createdAt: iso(0),
			}];
		});
		x.hook = { at: x.txCount + 1, before: () => x.h.events.session_shutdown({}, x.h.context) };
		await x.refresh();
		assert.equal(JSON.parse(await fs.readFile(x.h.stateFile, "utf8")).pendingWakes[0].pid, DEAD_PID);
		assert.equal(x.h.wakes.length, 0);
	} finally { await x.h.close(); }
});

test("a new session suppresses outbox records this process left behind without holding them", async () => {
	const task = makeTask({ action: "prompt", prompt: "held" });
	const x = await runtime({ tasks: [task], overrides: { randomUUID: () => "this-instance" } });
	try {
		const sessionFile = x.h.context.sessionManager.getSessionFile();
		const wake = { taskId: task.id, attemptId: "leaked", instanceId: "this-instance", pid: process.pid, sessionFile, action: "prompt", content: "held", createdAt: iso(0) };
		await x.edit(state => {
			state.tasks[0].history = [{
				attemptId: "leaked", startedAt: iso(-2000), completedAt: iso(-1000), durationMs: 1000,
				outcome: { status: "success" }, wakeDisposition: "pending",
			}];
			state.pendingWakes = [wake, { ...wake, attemptId: "other-process", pid: process.ppid }];
		});
		await x.h.start();
		const state = JSON.parse(await fs.readFile(x.h.stateFile, "utf8"));
		assert.deepEqual(state.pendingWakes.map(item => item.attemptId), ["other-process"]);
		assert.equal(state.tasks[0].history[0].wakeDisposition, "session-suppressed");
		assert.equal(x.h.wakes.length, 0);
	} finally { await x.h.close(); }
});

test("a store failure while recovering wakes does not stop the session from starting", async () => {
	const task = makeTask({ action: "prompt", prompt: "held" });
	const x = await runtime({ tasks: [task] });
	try {
		await x.edit(state => {
			state.pendingWakes = [{
				taskId: task.id, attemptId: "completed", pid: DEAD_PID,
				sessionFile: x.h.context.sessionManager.getSessionFile(), action: "prompt", content: "held", createdAt: iso(0),
			}];
		});
		x.hook = { at: 2, before: () => { throw x.failure(); } };
		await x.h.start();
		assert.match(x.errors.join("\n"), /Failed to recover pending scheduled wakes: store unavailable/);
		assert.ok(x.intervals.some(interval => interval.delay === 5000), "refresh loop started");
		assert.equal(x.live().length, 1);
		await x.refresh();
		assert.equal(JSON.parse(await fs.readFile(x.h.stateFile, "utf8")).pendingWakes[0].pid, process.pid);
	} finally { await x.h.close(); }
});

test("a new session expires wakes older than seven days even when their PID looks alive", async () => {
	const task = makeTask({ action: "prompt", prompt: "held" });
	const x = await runtime({ tasks: [task] });
	try {
		const DAY = 24 * 60 * 60_000;
		const wake = { taskId: task.id, pid: DEAD_PID, sessionFile: "/never/resumed.jsonl", action: "prompt", content: "old" };
		await x.edit(state => {
			state.tasks[0].result = { attemptId: "stale", wakeDisposition: "pending" };
			state.tasks[0].history = [{
				attemptId: "stale", startedAt: iso(-8 * DAY), completedAt: iso(-8 * DAY), durationMs: 0,
				outcome: { status: "success" }, wakeDisposition: "pending",
			}];
			state.pendingWakes = [
				{ ...wake, attemptId: "stale", createdAt: iso(-7 * DAY - 60_000) },
				// A dead owner's PID may now belong to an unrelated process.
				{ ...wake, attemptId: "reused-pid", pid: process.ppid, createdAt: iso(-30 * DAY) },
				{ ...wake, attemptId: "recent", createdAt: iso(-7 * DAY + 60_000) },
			];
		});
		await x.h.start();
		const state = JSON.parse(await fs.readFile(x.h.stateFile, "utf8"));
		assert.deepEqual(state.pendingWakes.map(item => item.attemptId), ["recent"]);
		assert.equal(state.tasks[0].result.wakeDisposition, "expired");
		await x.h.start();
		assert.equal((await x.h.tasks())[0].history[0].wakeDisposition, "expired");
	} finally { await x.h.close(); }
});
