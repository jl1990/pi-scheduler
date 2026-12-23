"use strict";

// Which scheduler instance owns a running command or a wake, when Pi replaces
// the instance on /reload or a session switch and the process stays the same.

const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../extensions/scheduler/scheduler-core.cjs");
const { until } = require("./helpers/runtime-harness.cjs");
const { DEAD_PID, SESSION, deferred, makeTask, makeRunning, sharedState } = require("./helpers/shared-state.cjs");

const history = (state) => state.tasks[0].history?.map((run) => [run.outcome.status, run.wakeDisposition]);
const SHELL = { action: "shell", command: "slow", wakeOn: "always", followUpPrompt: "Look at the result.", due: -1000 };

// A command that runs until the test ends it, or until its signal is aborted.
function command() {
	const gate = deferred();
	const run = { started: false, stopped: false, finish: () => gate.resolve({ code: 0, stdout: "done", stderr: "", killed: false }) };
	run.exec = (_file, _args, { signal }) => {
		run.started = true;
		signal.addEventListener("abort", () => {
			run.stopped = true;
			gate.resolve({ code: 143, stdout: "", stderr: "", killed: true });
		});
		return gate.promise;
	};
	return run;
}

async function startCommand(shared, options) {
	const run = command();
	const first = await shared.open({ exec: run.exec, ...options });
	await first.start();
	await until(() => run.started, "command started");
	return { run, first };
}

test("a task left running by a crashed Pi that had this process's PID is recovered at start", async (t) => {
	const shared = await sharedState(t, { tasks: [makeRunning({ type: "interval" }, { pid: process.pid })] });
	const h = await shared.open();
	await h.start();
	const [task] = (await shared.read()).tasks;
	assert.equal(task.status, "pending");
	assert.equal(task.runOwner, undefined);
	assert.equal(task.history[0].outcome.status, "interrupted");
});

test("a refresh also recovers a task whose dead owner had this process's PID", async (t) => {
	const shared = await sharedState(t);
	const h = await shared.open();
	await h.start();
	await shared.write({ revision: 9, tasks: [makeRunning({ type: "interval" }, { pid: process.pid })] });
	await h.refresh();
	assert.equal((await shared.read()).tasks[0].status, "pending");
});

test("a command started by an earlier instance is still owned while it runs", async (t) => {
	const shared = await sharedState(t, { tasks: [makeTask(SHELL)] });
	const { run, first } = await startCommand(shared);
	await first.stop("new");
	const second = await shared.open();
	await second.start("new");
	await second.refresh();
	assert.equal((await shared.read()).tasks[0].status, "running");
	run.finish();
	await first.settle();
	const state = await shared.read();
	assert.equal(state.tasks[0].status, "fired");
	assert.equal(state.tasks[0].history.length, 1);
	assert.equal(run.stopped, false);
});

test("an attempt that an earlier instance could not complete is recovered by the next one", async (t) => {
	const shared = await sharedState(t, { tasks: [makeTask({ ...SHELL, type: "interval" })] });
	const hooks = {};
	const { run, first } = await startCommand(shared, { hooks, sandbox: { console: { ...console, error() {} } } });
	await first.stop("new");
	const second = await shared.open();
	await second.start("new");
	hooks.beforeTransact = () => { throw new Error("store unavailable"); };
	run.finish();
	await first.settle();
	await second.refresh();
	const [task] = (await shared.read()).tasks;
	assert.equal(task.status, "pending");
	assert.equal(task.history[0].outcome.status, "interrupted");
});

for (const reason of ["reload", "new"]) {
	for (const action of ["cancel", "disable", "remove"]) {
		test(`${action} after ${reason} stops a command that the previous instance started`, async (t) => {
			const shared = await sharedState(t, { tasks: [makeTask({ ...SHELL, scope: "global" })] });
			const { run, first } = await startCommand(shared);
			const { id } = (await shared.read()).tasks[0];
			await first.stop(reason);
			const second = await shared.open();
			await second.start(reason);
			if (action === "cancel") await second.call("cancel_scheduled_task", { id });
			else await second.call("manage_scheduled_task", { action, id });
			assert.equal(run.stopped, true);
			await first.settle();
			const state = await shared.read();
			if (action === "remove") assert.deepEqual(state.tasks, []);
			else {
				assert.equal(state.tasks[0].runOwner, undefined);
				assert.deepEqual(history(state), [["cancelled", "not-requested"]]);
			}
			assert.deepEqual(state.pendingWakes, []);
		});
	}
}

test("schedulers over other state files do not stop each other's commands", async (t) => {
	const shared = await sharedState(t, { tasks: [makeTask(SHELL)] });
	const { run, first } = await startCommand(shared);
	const other = await (await sharedState(t, { revision: 500 })).open();
	await other.start();
	await other.call("schedule_task", { action: "notify", message: "x", schedule: "1h" });
	assert.equal(run.stopped, false);
	run.finish();
	await first.settle();
});

test("a snapshot read before a command was claimed does not stop it", async (t) => {
	const shared = await sharedState(t);
	const second = await shared.open();
	await second.start();
	await shared.store.transact((tasks) => { tasks.push(makeTask(SHELL)); });
	const stale = await shared.store.read();
	const { run, first } = await startCommand(shared);
	second.hooks.read = async () => stale;
	await second.refresh();
	assert.equal(run.stopped, false);
	run.finish();
	await first.settle();
	assert.equal((await shared.read()).tasks[0].status, "fired");
});

test("the wake of a command that was running at /reload is delivered once by the new instance", async (t) => {
	const shared = await sharedState(t, { tasks: [makeTask(SHELL)] });
	const { run, first } = await startCommand(shared);
	await first.stop("reload");
	const second = await shared.open();
	await second.start("reload");
	run.finish();
	await first.settle();
	assert.deepEqual(history(await shared.read()), [["success", "pending"]]);
	await second.refresh();
	await until(async () => history(await shared.read())[0][1] === "delivered", "delivered after the reload");
	await second.refresh();
	assert.equal(second.turns().length, 1);
	assert.match(second.turns()[0], /done[\s\S]*Look at the result\./);
	assert.deepEqual(first.turns(), []);
	assert.deepEqual((await shared.read()).pendingWakes, []);
});

test("a wake held at /reload is delivered once by the new instance", async (t) => {
	const shared = await sharedState(t, { tasks: [makeTask({ action: "prompt", prompt: "held prompt", due: -1000 })] });
	const first = await shared.open();
	first.context.isIdle = () => false;
	await first.start();
	await until(async () => (await shared.read()).pendingWakes.length === 1, "wake held");
	await first.settle();
	await first.stop("reload");
	assert.deepEqual(history(await shared.read()), [["success", "pending"]]);
	const second = await shared.open();
	await second.start("reload");
	await until(async () => history(await shared.read())[0][1] === "delivered", "delivered after the reload");
	assert.equal(second.turns().length, 1);
	assert.match(second.turns()[0], /held prompt/);
	assert.deepEqual(first.turns(), []);
});

for (const reason of ["reload", "new"]) {
	const kept = reason === "reload";
	for (const task of [SHELL, { action: "prompt", prompt: "wake", due: -1000 }]) {
		for (const moment of ["beforeTransact", "afterTransact"]) {
			test(`${reason} ${moment === "beforeTransact" ? "before" : "after"} a ${task.action} run is saved ${kept ? "keeps" : "suppresses"} its wake`, async (t) => {
				const shared = await sharedState(t, { tasks: [makeTask(task)] });
				const hooks = {};
				const first = await shared.open({ hooks });
				first.context.isIdle = () => false;
				await first.start();
				let transactions = 0;
				hooks[moment] = async () => {
					// The claim is the first transaction and the completion is the second.
					if (++transactions === 2) await first.stop(reason);
				};
				await until(async () => (await shared.read()).tasks[0].history?.length === 1, "run saved");
				await first.settle();
				const state = await shared.read();
				assert.deepEqual(history(state), [["success", kept ? "pending" : "session-suppressed"]]);
				assert.equal(state.pendingWakes.length, kept ? 1 : 0);
			});
		}
	}
}

test("a wake held at /reload by a session without a file is suppressed, since nothing can recover it", async (t) => {
	const shared = await sharedState(t, { tasks: [makeTask({ action: "prompt", prompt: "held", scope: "global", due: -1000 })] });
	const h = await shared.open({ sessionFile: null });
	h.context.isIdle = () => false;
	await h.start();
	await until(async () => (await shared.read()).tasks[0].history?.length === 1, "run saved");
	await h.settle();
	await h.stop("reload");
	assert.deepEqual(history(await shared.read()), [["success", "session-suppressed"]]);
});

for (const reason of ["quit", "new", "resume", "fork"]) {
	test(`${reason} still suppresses held wakes and the wake of a running command`, async (t) => {
		const shared = await sharedState(t, { tasks: [makeTask(SHELL), makeTask({ action: "prompt", prompt: "held", due: -1000 })] });
		const run = command();
		const h = await shared.open({ exec: run.exec });
		h.context.isIdle = () => false;
		await h.start();
		await until(async () => run.started && (await shared.read()).pendingWakes.length === 1, "running and held");
		await h.stop(reason);
		run.finish();
		await h.settle();
		const state = await shared.read();
		assert.deepEqual(state.tasks.map((task) => task.history[0].wakeDisposition), ["session-suppressed", "session-suppressed"]);
		assert.deepEqual(state.pendingWakes, []);
	});
}

test("a wake claimed for recovery just before /reload is delivered by the new instance", async (t) => {
	const task = makeTask({ action: "prompt", prompt: "saved", type: "interval" });
	const at = new Date().toISOString();
	task.history = [{ attemptId: "saved", startedAt: at, completedAt: at, durationMs: 0, outcome: { status: "success" }, wakeDisposition: "pending" }];
	const wake = { taskId: task.id, attemptId: "saved", pid: DEAD_PID, sessionFile: SESSION, action: "prompt", content: "saved", createdAt: at };
	const shared = await sharedState(t, { tasks: [task], pendingWakes: [wake] });
	const hooks = {};
	const first = await shared.open({ hooks });
	hooks.afterTransact = async ({ result }) => {
		if (result?.length !== 1) return;
		hooks.afterTransact = undefined;
		await first.stop("reload");
	};
	await first.start();
	await first.settle();
	assert.deepEqual(history(await shared.read()), [["success", "pending"]]);
	const second = await shared.open();
	await second.start("reload");
	await until(async () => history(await shared.read())[0][1] === "delivered", "delivered after the reload");
	assert.deepEqual([first.turns().length, second.turns().length], [0, 1]);
});

test("a run that asks for no wake is not recorded as session-suppressed by /reload", async (t) => {
	const run = command();
	const shared = await sharedState(t, { tasks: [makeTask({ ...SHELL, wakeOn: "failure" })] });
	const h = await shared.open({ exec: run.exec });
	await h.start();
	await until(() => run.started, "running");
	await h.stop("reload");
	run.finish();
	await h.settle();
	assert.deepEqual(history(await shared.read()), [["success", "suppressed"]]);
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quiet = { console: { ...console, error() {} } };

for (const [kind, task] of [["held", { action: "prompt", prompt: "wake", due: -1000 }], ["direct", SHELL]]) {
	for (const [retry, failure] of [["refresh", "before"], ["refresh", "after"], ["reload", "before"]]) {
		test(`a ${kind} wake is sent only once when saving its delivery failed ${failure} the write and the next ${retry} saves it`, async (t) => {
			const shared = await sharedState(t, { tasks: [makeTask(task)] });
			const hooks = {};
			const first = await shared.open({ hooks, sandbox: quiet });
			let idle = kind === "direct";
			first.context.isIdle = () => idle;
			// Pi starts the turn while the scheduler still saves the delivery.
			let failing = false;
			const fail = () => { if (failing && first.turns().length > 0) throw new Error("locked"); };
			hooks.beforeTransact = failure === "before" ? fail : undefined;
			hooks.mutated = failure === "after" ? fail : undefined;
			failing = true;
			await first.start();
			await until(async () => (await shared.read()).tasks[0].history?.length === 1, "run saved");
			await first.settle();
			idle = true;
			if (kind === "held") await first.events.agent_settled({}, first.context);
			await until(() => first.turns().length === 1, "sent");
			await first.settle();
			assert.deepEqual(history(await shared.read()), [["success", "pending"]], "the failure left it pending");
			failing = false;
			if (retry === "refresh") {
				await first.refresh();
				await first.settle();
			}
			await first.stop("reload");
			assert.deepEqual(history(await shared.read()), [["success", "delivered"]]);
			assert.deepEqual((await shared.read()).pendingWakes, []);
			const second = await shared.open();
			await second.start("reload");
			await sleep(30);
			assert.deepEqual(second.turns(), []);
		});
	}
}

test("a locked state file does not hold up quitting with a held wake", async (t) => {
	const shared = await sharedState(t, { tasks: [makeTask({ action: "prompt", prompt: "held", due: -1000 })] });
	const hooks = {};
	const h = await shared.open({ hooks, sandbox: quiet });
	h.context.isIdle = () => false;
	await h.start();
	await until(async () => (await shared.read()).pendingWakes.length === 1, "wake held");
	await h.settle();
	const lock = deferred();
	hooks.beforeTransact = () => lock.promise;
	const unlock = setTimeout(lock.resolve, 3000);
	const startedAt = Date.now();
	await h.stop();
	const waited = Date.now() - startedAt;
	clearTimeout(unlock);
	lock.resolve();
	assert.ok(waited < 2000, `quitting took ${waited} ms`);
	await until(async () => history(await shared.read())[0][1] === "session-suppressed", "saved once the lock is free");
});

test("a delivery that a refresh saved while it waited for the lock is not saved again", async (t) => {
	const shared = await sharedState(t, { tasks: [makeTask(SHELL)] });
	const hooks = {};
	const h = await shared.open({ hooks });
	const lock = deferred();
	hooks.beforeTransact = () => {
		if (h.turns().length === 0) return;
		hooks.beforeTransact = undefined;
		return lock.promise;
	};
	await h.start();
	await until(() => h.turns().length === 1, "sent");
	await h.refresh();
	await until(async () => history(await shared.read())[0][1] === "delivered", "saved by the refresh");
	lock.resolve();
	await h.settle();
	assert.deepEqual(history(await shared.read()), [["success", "delivered"]]);
	assert.deepEqual((await shared.read()).pendingWakes, []);
});

test("the held wake of a task that was removed meanwhile is sent once and leaves nothing pending", async (t) => {
	const shared = await sharedState(t, { tasks: [makeTask({ action: "prompt", prompt: "held", due: -1000 })] });
	const h = await shared.open();
	let idle = false;
	h.context.isIdle = () => idle;
	await h.start();
	await until(async () => (await shared.read()).pendingWakes.length === 1, "wake held");
	await h.settle();
	await h.call("manage_scheduled_task", { action: "remove", id: (await shared.read()).tasks[0].id });
	idle = true;
	await h.events.agent_settled({}, h.context);
	await until(async () => (await shared.read()).pendingWakes.length === 0, "nothing pending");
	assert.equal(h.turns().length, 1);
});

test("a failure to save the suppression at shutdown is reported, whatever was thrown", async (t) => {
	const errors = [];
	const shared = await sharedState(t, { tasks: [makeTask({ action: "prompt", prompt: "held", due: -1000 })] });
	for (const thrown of [new Error("disk full"), "disk full"]) {
		const hooks = {};
		const h = await shared.open({ hooks, sandbox: { console: { ...console, error: (text) => errors.push(text) } } });
		h.context.isIdle = () => false;
		await h.start();
		await until(async () => (await shared.read()).pendingWakes.length === 1, "wake held");
		await h.settle();
		hooks.beforeTransact = () => { throw thrown; };
		await h.stop();
		hooks.beforeTransact = undefined;
	}
	assert.deepEqual(errors, Array(2).fill("Failed to mark held scheduled wakes suppressed on shutdown: disk full"));
});

for (const when of ["still waits for the lock", "failed"]) {
	test(`a wake whose delivery ${when} at /reload is not sent again by the new instance`, async (t) => {
		const shared = await sharedState(t, { tasks: [makeTask({ action: "prompt", prompt: "held", due: -1000 })] });
		const hooks = {};
		const first = await shared.open({ hooks, sandbox: quiet });
		let idle = false;
		first.context.isIdle = () => idle;
		await first.start();
		await until(async () => (await shared.read()).pendingWakes.length === 1, "wake held");
		await first.settle();
		const lock = deferred();
		hooks.beforeTransact = () => { if (when === "failed") throw new Error("disk full"); return lock.promise; };
		idle = true;
		await first.events.agent_settled({}, first.context);
		await until(() => first.turns().length === 1, "sent");
		await first.stop("reload");
		const second = await shared.open();
		await second.start("reload");
		await sleep(30);
		await second.refresh();
		await second.settle();
		assert.deepEqual(second.turns(), []);
		assert.deepEqual(history(await shared.read()), [["success", "delivered"]], "the new instance saves it");
		assert.deepEqual((await shared.read()).pendingWakes, []);
		lock.resolve();
		await first.settle();
		assert.deepEqual(history(await shared.read()), [["success", "delivered"]]);
	});
}

test("a restored state file does not run a command again while an earlier instance still runs it", async (t) => {
	const shared = await sharedState(t, { revision: 40, tasks: [makeTask({ ...SHELL, scope: "global" })] });
	const backup = { ...await shared.read(), revision: 3 };
	const gates = [];
	const exec = () => { const gate = deferred(); gates.push(gate); return gate.promise; };
	const first = await shared.open({ exec });
	await first.start();
	await until(() => gates.length === 1, "command started");
	await first.stop("reload");
	await shared.write(backup);
	const second = await shared.open({ exec });
	await second.start("reload");
	await sleep(50);
	await second.refresh();
	await sleep(50);
	assert.equal(gates.length, 1, "not run twice at the same time");
	assert.ok((await shared.read()).revision <= 6, "it does not write in a loop while it waits");
	gates[0].resolve({ code: 0, stdout: "", stderr: "" });
	await first.settle();
	await second.refresh();
	await until(() => gates.length === 2, "the restored task runs afterwards");
	gates[1].resolve({ code: 0, stdout: "", stderr: "" });
	await until(async () => (await shared.read()).tasks[0].status === "fired", "finished");
});

test("a command does not keep the same task of another state file from running", async (t) => {
	const tasks = [makeTask(SHELL)];
	const { run, first } = await startCommand(await sharedState(t, { tasks }));
	const other = await startCommand(await sharedState(t, { tasks }));
	for (const command of [run, other.run]) command.finish();
	await first.settle();
	await other.first.settle();
});

test("a refresh does not announce a catch-up for a cron task that an earlier instance still runs", async (t) => {
	const shared = await sharedState(t, { revision: 40, tasks: [makeTask({ ...SHELL, type: "cron", schedule: "0 0 * * * *", due: -2 * 60 * 60_000 })] });
	const backup = { ...await shared.read(), revision: 3 };
	const { run, first } = await startCommand(shared);
	await first.stop("reload");
	await shared.write(backup);
	const second = await shared.open({ exec: async () => assert.fail("run twice") });
	const notices = [];
	second.context.hasUI = true;
	second.context.ui = { setWidget() {}, notify: (text) => notices.push(text) };
	await second.start("reload");
	await second.refresh();
	await sleep(20);
	assert.deepEqual(notices.filter((text) => text.startsWith("Catching up")), []);
	await second.stop();
	run.finish();
	await first.settle();
});

for (const listed of [true, false]) test(`after a restore and a /reload, a command that the file ${listed ? "still lists can be cancelled" : "no longer lists is left to finish"}`, async (t) => {
	const shared = await sharedState(t, { revision: 40, tasks: [makeTask({ ...SHELL, scope: "global" })] });
	const { run, first } = await startCommand(shared);
	const state = await shared.read();
	// Restored just before /reload, so no refresh of the first instance sees it.
	await shared.write({ ...state, revision: state.revision - 3, ...(listed ? {} : { tasks: [] }) });
	await first.stop("reload");
	const second = await shared.open();
	await second.start("reload");
	if (listed) await second.call("cancel_scheduled_task", { id: state.tasks[0].id });
	else for (let n = 0; n < 5; n++) await second.call("schedule_task", { action: "notify", message: "x", schedule: "1h" });
	assert.equal(run.stopped, listed);
	run.finish();
	await first.settle();
});

// The command below runs since revision 42, and the backup dates from before it.
for (const revision of [3, 40, 41, 42, 43, 60]) {
	for (const reload of [true, false]) {
		const when = `revision ${revision}${reload ? " and a /reload" : ""}`;
		test(`restoring a backup from before a command started neither stops nor repeats it: ${when}`, async (t) => {
			const shared = await sharedState(t, { revision: 40, tasks: [makeTask(SHELL)] });
			const { tasks } = await shared.read();
			const { run, first } = await startCommand(shared);
			assert.equal((await shared.read()).revision, 42);
			const again = deferred();
			let calls = 0;
			let current = first;
			if (reload) {
				await first.stop("reload");
				current = await shared.open({ exec: () => { calls++; return again.promise; } });
			}
			await shared.write({ revision, tasks });
			if (reload) await current.start("reload");
			for (let n = 0; n < 3; n++) {
				await current.call("schedule_task", { action: "notify", message: "x", schedule: "1h" });
				await current.refresh();
			}
			await sleep(20);
			assert.deepEqual([run.stopped, calls], [false, 0]);
			run.finish();
			again.resolve({ code: 0, stdout: "", stderr: "" });
			await first.settle();
		});

		// A higher revision without the task cannot be told from a removal.
		if (revision <= 42) test(`a command that a restored file does not list is left to finish: ${when}`, async (t) => {
			const shared = await sharedState(t, { revision: 40, tasks: [makeTask(SHELL)] });
			const { run, first } = await startCommand(shared);
			let current = first;
			if (reload) {
				await first.stop("reload");
				current = await shared.open();
			}
			await shared.write({ revision });
			if (reload) await current.start("reload");
			for (let n = 0; n < 3; n++) await current.call("schedule_task", { action: "notify", message: "x", schedule: "1h" });
			assert.equal(run.stopped, false);
			run.finish();
			await first.settle();
		});

		for (const action of ["remove", "disable", "cancel"]) {
			test(`${action} stops a command that a restored file still lists: ${when}`, async (t) => {
				const shared = await sharedState(t, { revision: 40, tasks: [makeTask({ ...SHELL, type: "interval" })] });
				const { run, first } = await startCommand(shared);
				const { tasks } = await shared.read();
				let current = first;
				if (reload) {
					await first.stop("reload");
					current = await shared.open();
				}
				await shared.write({ revision, tasks });
				if (reload) await current.start("reload");
				assert.equal(run.stopped, false);
				if (action === "cancel") await current.call("cancel_scheduled_task", { id: tasks[0].id });
				else await current.call("manage_scheduled_task", { action, id: tasks[0].id });
				assert.equal(run.stopped, true);
				await first.settle();
			});
		}
	}
}

test("a background save on a restored file does not make a later refresh stop the command", async (t) => {
	const shared = await sharedState(t, { revision: 40, tasks: [makeTask(SHELL)] });
	const { run, first } = await startCommand(shared);
	await shared.write({ revision: 42, tasks: [makeRunning({ type: "interval" })] });
	// The refresh recovers the other task, which writes revision 43.
	await first.refresh();
	assert.equal((await shared.read()).revision, 43);
	assert.equal(run.stopped, false);
	run.finish();
	await first.settle();
});

for (const reload of [true, false]) test(`a command whose task another Pi removes is stopped${reload ? " by the instance after /reload" : ""}`, async (t) => {
	const shared = await sharedState(t, { revision: 40, tasks: [makeTask(SHELL)] });
	const { run, first } = await startCommand(shared);
	if (reload) await first.stop("reload");
	await shared.store.transact((tasks) => { tasks.length = 0; });
	if (reload) await (await shared.open()).start("reload");
	else await first.refresh();
	assert.equal(run.stopped, true);
	await first.settle();
});

test("a command that another Pi recorded as interrupted is stopped", async (t) => {
	const shared = await sharedState(t, { revision: 40, tasks: [makeTask(SHELL)] });
	const { run, first } = await startCommand(shared);
	await shared.store.transact((tasks) => { core.recoverInterruptedTasks(tasks, new Date(), { isOwnerActive: () => false }); });
	await first.refresh();
	assert.equal(run.stopped, true);
	await first.settle();
});

test("a second restore that lists the command again lets it be cancelled", async (t) => {
	const shared = await sharedState(t, { revision: 40, tasks: [makeTask(SHELL)] });
	const { run, first } = await startCommand(shared);
	const running = await shared.read();
	await shared.write({ revision: 5 });
	await first.refresh();
	await shared.write({ ...running, revision: 4 });
	await first.call("cancel_scheduled_task", { id: running.tasks[0].id });
	assert.equal(run.stopped, true);
	await first.settle();
});

test("a read from before the claim that arrives late does not hide a later removal", async (t) => {
	const shared = await sharedState(t, { revision: 40 });
	const hooks = {};
	const other = await shared.open({ hooks, sessionFile: `${SESSION}.other` });
	await other.start();
	const run = command();
	const first = await shared.open({ exec: run.exec });
	await first.start();
	await shared.store.transact((tasks) => { tasks.push(makeTask(SHELL)); });
	const read = deferred();
	const late = deferred();
	hooks.read = async (store) => {
		const snapshot = await store.read();
		read.resolve();
		await late.promise;
		return snapshot;
	};
	const refreshed = other.refresh();
	await read.promise;
	await first.refresh();
	await until(() => run.started, "command started");
	delete hooks.read;
	late.resolve();
	await refreshed;
	await first.refresh();
	await shared.store.transact((tasks) => { tasks.length = 0; });
	await first.refresh();
	assert.equal(run.stopped, true);
	await first.settle();
});

test("a command starts although memory still shows the state from before its claim", async (t) => {
	const shared = await sharedState(t, { revision: 40, tasks: [makeTask({ ...SHELL, due: 300 })] });
	const run = command();
	const hooks = {};
	const h = await shared.open({ exec: run.exec, hooks });
	await h.start();
	await shared.write({ ...await shared.read(), revision: 3 });
	// The refresh reads the restored file before the claim. The claim then reads it
	// again, but the refresh installs its older state in the meantime.
	const reads = [];
	hooks.read = async (store) => {
		const snapshot = await store.read();
		const gate = deferred();
		reads.push({ revision: snapshot.revision, release: gate.resolve });
		await gate.promise;
		return snapshot;
	};
	const refreshed = h.refresh();
	await until(() => reads.length === 2, "the claim reads the file again");
	delete hooks.read;
	assert.deepEqual(reads.map(({ revision }) => revision), [3, 4]);
	reads[0].release();
	await refreshed;
	reads[1].release();
	await until(() => run.started, "command started");
	run.finish();
	await h.settle();
	assert.equal((await shared.read()).tasks[0].history[0].outcome.status, "success");
});
