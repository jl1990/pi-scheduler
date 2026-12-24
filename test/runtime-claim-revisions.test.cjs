"use strict";

const test = require("node:test");
const { setTimeout: sleep } = require("node:timers/promises");
const assert = require("node:assert/strict");
const core = require("../extensions/scheduler/scheduler-core.cjs");
const { until } = require("./helpers/runtime-harness.cjs");
const { SESSION, deferred, makeTask, makeRunning, sharedState } = require("./helpers/shared-state.cjs");
const { SHELL, command, startCommand } = require("./helpers/running-command.cjs");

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

test("a command that another Pi recorded as interrupted is not claimed again by a write", async (t) => {
	const shared = await sharedState(t, { revision: 40, tasks: [makeTask({ ...SHELL, type: "interval" })] });
	const { run, first } = await startCommand(shared);
	await shared.store.transact((tasks) => { core.recoverInterruptedTasks(tasks, new Date(), { isOwnerActive: () => false }); });
	await first.call("schedule_task", { action: "notify", message: "x", schedule: "1h" });
	assert.equal(run.stopped, true);
	await first.settle();
	const { tasks: [task] } = await shared.read();
	assert.deepEqual([task.status, task.runOwner, task.runCount], ["pending", undefined, 1]);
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
