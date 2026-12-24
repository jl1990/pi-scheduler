"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { makeTask, makeRunning, sharedState } = require("./helpers/shared-state.cjs");
const { history, SHELL, startCommand } = require("./helpers/running-command.cjs");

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
