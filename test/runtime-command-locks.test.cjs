"use strict";

const test = require("node:test");
const { setTimeout: sleep } = require("node:timers/promises");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { until } = require("./helpers/runtime-harness.cjs");
const { clock, deferred, makeTask, sharedState } = require("./helpers/shared-state.cjs");
const { history, SHELL, startCommand, notified } = require("./helpers/running-command.cjs");

test("a command goes on when its lock disappears while it runs", async (t) => {
	const shared = await sharedState(t, { tasks: [makeTask(SHELL)] });
	const { run, first } = await startCommand(shared);
	const dir = path.dirname(shared.file);
	const locks = async () => (await fs.readdir(dir)).filter((name) => name.includes(".run-"));
	const [lock] = await locks();
	await fs.rmdir(path.join(dir, lock));
	await until(async () => (await locks()).length === 1, "took the lock again", 4000);
	assert.equal(run.stopped, false);
	run.finish();
	await first.settle();
	assert.deepEqual(history(await shared.read()).map(([status]) => status), ["success"]);
	assert.deepEqual(await locks(), []);
});

test("a busy command lease skips the write and the next refresh retries after release", async (t) => {
	const task = makeTask(SHELL);
	const shared = await sharedState(t, { tasks: [task] });
	const release = await shared.store.tryLockCommand(task.id);
	let runs = 0;
	const h = await shared.open({ exec: async () => {
		runs++;
		return { code: 0, stdout: "", stderr: "" };
	} });
	try {
		await h.start();
		const before = (await shared.read()).revision;
		await h.refresh();
		await sleep(80);
		assert.equal(runs, 0);
		assert.equal((await shared.read()).revision, before);
	} finally {
		await release();
	}
	await h.refresh();
	await until(() => runs === 1, "ran after release");
	await h.settle();
	await h.refresh();
	assert.equal((await shared.read()).tasks[0].runCount, 1);
});

const lockPath = async (shared, id) => {
	const release = await shared.store.tryLockCommand(id);
	const dir = path.dirname(shared.file);
	const name = (await fs.readdir(dir)).find((entry) => entry.includes(".run-"));
	await release();
	return path.join(dir, name);
};
const counted = (runs) => async (_shell, args) => { runs.push(args.at(-1)); return { code: 0, stdout: "", stderr: "" }; };

test("a command lock that cannot be taken is reported, and retried only on a refresh", async (t) => {
	const task = makeTask(SHELL);
	const shared = await sharedState(t, { tasks: [task] });
	const lock = await lockPath(shared, task.id);
	await fs.mkdir(lock);
	await fs.writeFile(path.join(lock, "file"), "");
	await fs.utimes(lock, new Date(0), new Date(0));
	const now = performance.now.bind(performance);
	let ahead = 0;
	t.mock.method(performance, "now", () => now() + ahead);
	const runs = [];
	const h = await shared.open({ exec: counted(runs) });
	const notices = notified(h);
	h.context.hasUI = true;
	await h.start();
	await sleep(100);
	ahead = 5000;
	await h.refresh();
	await until(() => notices.some((notice) => /ENOTEMPTY/.test(notice)), "the error was shown");
	const { revision } = await shared.read();
	await sleep(200);
	assert.equal((await shared.read()).revision, revision);
	await fs.rm(path.join(lock, "file"));
	await fs.utimes(lock, new Date(0), new Date(0));
	await h.refresh();
	await sleep(50);
	ahead = 10_000;
	await h.refresh();
	await until(() => runs.length === 1, "it ran once the lock could be taken");
	await h.settle();
});

test("a cron occurrence that meets a lock runs once the lock is free, also without catch-up", async (t) => {
	const at = new Date(Date.now() + 2000);
	const task = makeTask({ ...SHELL, type: "cron", schedule: `${at.getSeconds()} ${at.getMinutes()} ${at.getHours()} * * *`, due: undefined });
	const shared = await sharedState(t, { tasks: [task] });
	const release = await shared.store.tryLockCommand(task.id);
	const runs = [];
	const h = await shared.open({ env: { PI_SCHEDULER_CATCHUP_MAX: "0" }, exec: counted(runs) });
	await h.start();
	await sleep(at.getTime() - Date.now() + 200);
	await h.refresh();
	await sleep(50);
	assert.deepEqual(runs, []);
	await release();
	await h.refresh();
	await until(() => runs.length === 1, "the occurrence ran");
	await h.settle();
	assert.equal((await shared.read()).tasks[0].runCount, 1);
});

test("a missed cron command that stays busy is announced once", async (t) => {
	const at = new Date(Date.now() - 60_000);
	const task = makeTask({ ...SHELL, type: "cron", schedule: `${at.getMinutes()} ${at.getHours()} * * *`, due: undefined });
	task.nextRun = task.dueAt = new Date(new Date(at).setSeconds(0, 0)).toISOString();
	const shared = await sharedState(t, { tasks: [task] });
	const release = await shared.store.tryLockCommand(task.id);
	const runs = [];
	const h = await shared.open({ exec: counted(runs) });
	const notices = notified(h);
	h.context.hasUI = true;
	await h.start();
	for (let i = 0; i < 3; i++) {
		await h.refresh();
		await sleep(50);
	}
	assert.equal(notices.filter((notice) => /Catching up/.test(notice)).length, 1);
	await release();
	await h.refresh();
	await until(() => runs.length === 1, "ran after release");
	await h.settle();
});

test("a task that expires while it is claimed does not keep its lock", async (t) => {
	const task = makeTask({ ...SHELL, due: 300 });
	const shared = await sharedState(t, { revision: 50, tasks: [{ ...task, expiresAt: new Date(Date.now() + 500).toISOString() }] });
	const now = performance.now.bind(performance);
	let ahead = 0;
	t.mock.method(performance, "now", () => now() + ahead);
	const runs = [];
	const hooks = {};
	const h = await shared.open({ hooks, exec: counted(runs) });
	await h.start();
	hooks.beforeTransact = () => sleep(400);
	let restored = false;
	hooks.afterTransact = async () => {
		if (restored) return;
		restored = true;
		hooks.beforeTransact = undefined;
		assert.equal((await shared.read()).tasks[0].status, "expired");
		await shared.write({ revision: 20, updatedAt: new Date(Date.now() - 60_000).toISOString(), tasks: [task] });
		await h.refresh();
	};
	await until(() => restored, "the backup was restored");
	for (let i = 0; i < 4 && runs.length === 0; i++) {
		await sleep(100);
		ahead += 5000;
		await h.refresh();
	}
	await until(() => runs.length === 1, "the restored task ran");
	await h.settle();
});

test("a missed cron command that is still busy does not hold up the others", async (t) => {
	const missed = (minutes, command) => {
		const at = new Date(Math.floor(Date.now() / 60_000 - minutes) * 60_000);
		const task = makeTask({ ...SHELL, command, type: "cron", schedule: `${at.getMinutes()} ${at.getHours()} * * *`, due: undefined });
		task.nextRun = task.dueAt = at.toISOString();
		return task;
	};
	const busy = missed(1, "busy");
	const shared = await sharedState(t, { tasks: [busy, missed(3, "other")] });
	const release = await shared.store.tryLockCommand(busy.id);
	const runs = [];
	const h = await shared.open({ exec: counted(runs) });
	await h.start();
	await until(() => runs.length === 1, "the other one ran");
	assert.deepEqual(runs, ["other"]);
	await release();
	await h.settle();
});

test("an attempt that finds the lock busy after its session ended does not stay behind", async (t) => {
	const task = makeTask(SHELL);
	const shared = await sharedState(t, { tasks: [task] });
	const release = await shared.store.tryLockCommand(task.id);
	const claiming = deferred();
	const proceed = deferred();
	const hooks = {};
	const h = await shared.open({ hooks });
	await h.start();
	hooks.beforeTransact = () => {
		claiming.resolve();
		return proceed.promise;
	};
	await claiming.promise;
	await h.stop("new");
	proceed.resolve();
	await sleep(100);
	await release();
	const attempts = globalThis[Symbol.for("pi-scheduler.liveAttempts")];
	await until(() => ![...attempts.values()].some(({ taskId }) => taskId === task.id), "the attempt ended");
});

test("an error right after a command was claimed is shown and saved", async (t) => {
	const shared = await sharedState(t, { tasks: [makeTask(SHELL)] });
	const runs = [];
	let failed = false;
	const hooks = { afterTransact: async () => {
		if (failed || (await shared.read()).tasks[0].status !== "running") return;
		failed = true;
		throw new Error("disk trouble");
	} };
	const h = await shared.open({ hooks, exec: counted(runs) });
	const notices = notified(h);
	h.context.hasUI = true;
	await h.start();
	await until(() => notices.some((notice) => /disk trouble/.test(notice)), "the error was shown");
	await h.settle();
	assert.equal((await shared.read()).tasks[0].lastStatus, "error");
	assert.deepEqual(runs, []);
});

test("an error while a cancelled command is saved is not shown as its failure", async (t) => {
	const shared = await sharedState(t, { tasks: [makeTask(SHELL)] });
	const gate = deferred();
	let started = false;
	const hooks = {};
	const h = await shared.open({ hooks, exec: () => { started = true; return gate.promise; } });
	const notices = notified(h);
	h.context.hasUI = true;
	await h.start();
	await until(() => started, "command started");
	await h.call("cancel_scheduled_task", { id: (await shared.read()).tasks[0].id });
	let failed = false;
	hooks.beforeTransact = () => {
		if (failed) return;
		failed = true;
		throw new Error("disk trouble");
	};
	gate.resolve({ code: 0, stdout: "", stderr: "" });
	await until(() => failed, "the store failed");
	await h.settle();
	assert.deepEqual(notices.filter((notice) => /disk trouble/.test(notice)), []);
});

test("a shell task that expires during lock acquisition never starts and releases its lock", async (t) => {
	const task = makeTask({ ...SHELL, expiresIn: "10s" });
	const shared = await sharedState(t, { tasks: [task] });
	const runs = [];
	let ahead = 0;
	const h = await shared.open({
		sandbox: { Date: clock(() => ahead) },
		exec: counted(runs),
		modules: {
			"./task-store.cjs": (mod) => ({
				createTaskStore(options) {
					const store = mod.createTaskStore(options);
					return { ...store, async tryLockCommand(id) {
						const release = await store.tryLockCommand(id);
						ahead += 12_000;
						return release;
					} };
				},
			}),
		},
	});
	await h.start();
	await until(async () => (await shared.read()).tasks[0].status !== "pending", "claim finished");
	await h.settle();
	assert.equal((await shared.read()).tasks[0].status, "expired");
	assert.deepEqual(runs, []);
	const release = await shared.store.tryLockCommand(task.id);
	assert.ok(release);
	await release();
});

test("a command that cannot get its lock is reported once, writes nothing, and runs when it can", async (t) => {
	// A refresh only catches up a cron run that is more than five seconds late.
	const missed = new Date(Date.now() - 20_000);
	const schedule = `${missed.getSeconds()} ${missed.getMinutes()} ${missed.getHours()} * * *`;
	const shared = await sharedState(t, { tasks: [
		makeTask(SHELL), makeTask({ ...SHELL, type: "cron", schedule, due: missed.setMilliseconds(0) - Date.now() }),
	] });
	const runs = [];
	let blocked = true;
	let attempts = 0;
	const h = await shared.open({
		exec: counted(runs),
		modules: {
			"./task-store.cjs": (mod) => ({
				createTaskStore(options) {
					const store = mod.createTaskStore(options);
					return { ...store, async tryLockCommand(id) {
						attempts++;
						if (blocked) throw Object.assign(new Error("Pi cannot check /x."), { commandLock: true });
						return store.tryLockCommand(id);
					} };
				},
			}),
		},
	});
	const notices = notified(h);
	const reports = () => notices.filter((notice) => /cannot check/.test(notice));
	h.context.hasUI = true;
	await h.start();
	await until(() => reports().length === 2, "both tasks were reported");
	const { revision, tasks } = await shared.read();
	for (let i = 0; i < 3; i++) {
		const before = attempts;
		await h.refresh();
		await until(() => attempts >= before + 2, "Pi keeps trying");
		await h.settle();
	}
	assert.deepEqual(reports().sort(), tasks.map(({ id }) => `Scheduled task ${id} has not started: Pi cannot check /x.`).sort());
	assert.equal((await shared.read()).revision, revision);
	assert.deepEqual(runs, []);

	blocked = false;
	await h.refresh();
	await until(async () => (await shared.read()).tasks.every((task) => task.runCount === 1), "both commands ran");
	blocked = true;
	await shared.store.transact((current) => {
		Object.assign(current[0], { status: "pending", enabled: true, nextRun: tasks[0].nextRun });
	});
	await h.refresh();
	await until(() => reports().length > 2, "a new problem is reported again");
});
