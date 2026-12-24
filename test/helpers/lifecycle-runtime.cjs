"use strict";

const fs = require("node:fs/promises");
const { writeFileSync } = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const core = require("../../extensions/scheduler/scheduler-core.cjs");
const { harness } = require("./runtime-harness.cjs");

const ROOT = path.resolve(__dirname, "../..");
const realRequire = createRequire(path.join(ROOT, "extensions/scheduler/index.ts"));
const DEAD_PID = 2147483647;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const iso = (offsetMs) => new Date(Date.now() + offsetMs).toISOString();
const ok = async () => ({ code: 0, stdout: "", stderr: "" });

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

module.exports = { DEAD_PID, deferred, iso, makeCron, makeRunning, makeTask, runtime, sleep };
