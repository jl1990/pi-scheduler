"use strict";

// Several schedulers over one state file, each in its own harness. Pi builds a
// new extension instance on /reload and on every session switch, while a
// harness reuses its own, so a test needs two of them to reproduce either.

const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createRequire } = require("node:module");
const core = require("../../extensions/scheduler/scheduler-core.cjs");
const { createTaskStore } = require("../../extensions/scheduler/task-store.cjs");
const { harness } = require("./runtime-harness.cjs");

const ROOT = path.resolve(__dirname, "../..");
const SESSION = path.join(ROOT, "session.jsonl");
const DEAD_PID = 2147483647;
const realRequire = createRequire(path.join(ROOT, "extensions/scheduler/index.ts"));

function deferred() {
	let resolve;
	const promise = new Promise((done) => { resolve = done; });
	return { promise, resolve };
}

// The Date of a scheduler whose clock is ahead, as after the computer slept.
const clock = (ahead) => class extends Date {
	constructor(...args) { super(...(args.length ? args : [Date.now() + ahead()])); }
	static now() { return Date.now() + ahead(); }
};

function makeTask({ due, ...input } = {}) {
	const task = core.createScheduledTask({
		action: "notify", message: "hi", type: "once", schedule: "1h", scope: "session", sessionFile: SESSION, cwd: ROOT, ...input,
	}, new Date());
	if (due !== undefined) task.nextRun = task.dueAt = new Date(Date.now() + due).toISOString();
	return task;
}

function makeRunning(input, owner) {
	const task = makeTask(input);
	core.markScheduledTaskRunning([task], task.id, new Date(), { runOwner: { pid: DEAD_PID, attemptId: `attempt-${task.id}`, sessionFile: SESSION, ...owner } });
	return task;
}

async function sharedState(t, state = {}) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-scheduler-shared-"));
	const file = path.join(dir, "tasks.json");
	const read = async () => JSON.parse(await fs.readFile(file, "utf8"));
	const write = (value) => fs.writeFile(file, JSON.stringify({ version: 2, revision: 1, tasks: [], pendingWakes: [], ...value }));
	await write(state);
	const opened = [];
	t.after(async () => {
		for (const h of opened) await h.close();
		await fs.rm(dir, { recursive: true, force: true });
	});

	// hooks.beforeTransact, hooks.mutated (before the write) and hooks.afterTransact
	// see every transaction of this scheduler; hooks.read wraps its reads. Overrides go to the harness.
	async function open({ exec, sessionFile = SESSION, mode = "tui", hooks = {}, ...overrides } = {}) {
		const intervals = [];
		const h = await harness(ROOT, exec ?? (async () => ({ code: 0, stdout: "", stderr: "" })), {
			process: { ...process, env: { ...process.env, PI_SCHEDULER_STATE_FILE: file, ...overrides.env } },
			setInterval(callback, delay) { intervals.push({ callback, delay }); return { unref() {} }; },
			clearInterval() {},
			require(id) {
				const module = realRequire(id);
				if (overrides.modules?.[id]) return { ...module, ...overrides.modules[id](module) };
				if (id !== "./task-store.cjs") return module;
				return {
					createTaskStore(options) {
						const store = module.createTaskStore(options);
						return {
							...store,
							read: () => (hooks.read ? hooks.read(store) : store.read()),
							async transact(mutator) {
								await hooks.beforeTransact?.();
								const transaction = await store.transact(async (...args) => {
									const result = await mutator(...args);
									await hooks.mutated?.();
									return result;
								});
								await hooks.afterTransact?.(transaction);
								return transaction;
							},
						};
					},
				};
			},
			...overrides.sandbox,
		});
		h.context.sessionManager.getSessionFile = () => sessionFile;
		h.context.mode = mode;
		h.hooks = hooks;
		// Launching Pi ("startup") also holds wakes back for the user's first prompt.
		h.start = (reason = "resume") => h.events.session_start({ type: "session_start", reason }, h.context);
		h.stop = (reason = "quit") => h.events.session_shutdown({ type: "session_shutdown", reason }, h.context);
		// The callback only settles once the refresh is done; a running command does not hold it.
		h.refresh = () => intervals.findLast(({ delay }) => delay === 5000).callback();
		h.refreshing = (every = 5000) => intervals.some(({ delay }) => delay === every);
		h.turns = () => h.messages.filter(({ options }) => options?.triggerTurn).map(({ message }) => message.content);
		h.shown = () => h.messages.map(({ message }) => message.content);
		opened.push(h);
		return h;
	}

	return { file, read, write, open, store: createTaskStore({ stateFile: file, sanitize: core.sanitizeTasks }) };
}

module.exports = { ROOT, SESSION, DEAD_PID, deferred, clock, makeTask, makeRunning, sharedState };
