"use strict";

const test = require("node:test");
const { setTimeout: sleep } = require("node:timers/promises");
const assert = require("node:assert/strict");
const core = require("../extensions/scheduler/scheduler-core.cjs");
const { until } = require("./helpers/runtime-harness.cjs");
const { SESSION, deferred, makeTask, sharedState } = require("./helpers/shared-state.cjs");
const { history, SHELL, startCommand, notified } = require("./helpers/running-command.cjs");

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
	assert.ok((await shared.read()).revision <= 6, "it does not write in a loop while it waits");
	gates[0].resolve({ code: 0, stdout: "", stderr: "" });
	await first.settle();
	await second.refresh();
	await second.settle();
	assert.equal(gates.length, 1, "its result counts for the restored task");
	assert.equal((await shared.read()).tasks[0].status, "fired");
});

// Starts a command and restores the state from before its claim, with changes to the task.
async function startAndRestore(t, input, change = {}) {
	const shared = await sharedState(t, { revision: 40, tasks: [makeTask({ ...SHELL, scope: "global", ...input })] });
	const backup = await shared.read();
	const hooks = {};
	const { run, first } = await startCommand(shared, { hooks });
	const claimed = (await shared.read()).tasks[0];
	Object.assign(backup.tasks[0], change);
	const restore = () => shared.write(backup);
	await restore();
	return { shared, run, first, claimed, hooks, restore };
}

for (const type of ["once", "interval"]) test(`a refresh claims a restored ${type} task again for the command that still runs`, async (t) => {
	const { shared, run, first, claimed } = await startAndRestore(t, { type });
	await first.refresh();
	const state = await shared.read();
	for (const key of ["status", "lastStatus", "runOwner", "runAttemptId", "startedAt"]) assert.deepEqual(state.tasks[0][key], claimed[key], key);
	await first.refresh();
	assert.equal((await shared.read()).revision, state.revision, "written once");
	run.finish();
	await first.settle();
	await first.refresh();
	const [task] = (await shared.read()).tasks;
	assert.equal(task.status, type === "once" ? "fired" : "pending");
	assert.equal(task.runCount, 1);
	assert.deepEqual(history(await shared.read()), [["success", "delivered"]]);
	assert.equal(first.turns().length, 1);
});

test("another Pi expiring a restored backup does not discard an already running command", async (t) => {
	const { shared, run, first, claimed } = await startAndRestore(t, { expiresIn: "1m" });
	await shared.store.transact((tasks) => core.expireOverdueTasks(tasks, new Date(claimed.expiresAt)));
	assert.equal((await shared.read()).tasks[0].status, "expired");
	run.finish();
	await first.settle();
	const saved = await shared.read();
	assert.equal(saved.tasks[0].status, "fired");
	assert.equal(saved.tasks[0].expiredAt, undefined);
	assert.equal(saved.tasks[0].runCount, 1);
	assert.deepEqual(history(saved), [["success", "delivered"]]);
	assert.equal(first.turns().length, 1);
});

test("a command that ends before the restore is noticed is recorded in the restored task", async (t) => {
	const { shared, run, first } = await startAndRestore(t);
	run.finish();
	await first.settle();
	assert.equal((await shared.read()).tasks[0].status, "fired");
	assert.deepEqual(history(await shared.read()), [["success", "delivered"]]);
});

test("a restored task with the same command counts as run, whatever edits it had before", async (t) => {
	const { shared, run, first, claimed } = await startAndRestore(t, {}, { executionRevision: "from-an-earlier-edit" });
	await first.refresh();
	assert.equal((await shared.read()).tasks[0].runOwner.attemptId, claimed.runOwner.attemptId);
	run.finish();
	await first.settle();
	assert.deepEqual(history(await shared.read()), [["success", "delivered"]]);
});

test("a restored task with another command runs after the current one", async (t) => {
	const { shared, run, first } = await startAndRestore(t, {}, { command: "edited" });
	await first.refresh();
	assert.equal((await shared.read()).tasks[0].status, "pending");
	run.finish();
	await first.settle();
	assert.equal((await shared.read()).tasks[0].runCount, 0);
	await until(async () => (await shared.read()).tasks[0].status === "fired", "the edited command ran");
});

for (const [name, change] of Object.entries({
	disabled: { enabled: false },
	cancelled: { enabled: false, status: "cancelled" },
	"claimed by another Pi": { status: "running", startedAt: new Date().toISOString(), runOwner: { pid: process.ppid, attemptId: "other" } },
	"being stopped by another Pi": { runOwner: { pid: process.ppid, attemptId: "other", stopRequested: true } },
})) for (const noticed of ["by a refresh", "when the command ends"]) test(`a restored task that is ${name} is not claimed for a running command: noticed ${noticed}`, async (t) => {
	const { shared, run, first } = await startAndRestore(t, {}, change);
	const { tasks: [before] } = await shared.read();
	if (noticed === "by a refresh") {
		await first.refresh();
		assert.deepEqual((await shared.read()).tasks, [before]);
	}
	run.finish();
	await first.settle();
	const { tasks: [task] } = await shared.read();
	assert.deepEqual([task.status, task.runCount, task.runOwner?.attemptId], [before.status, 0, change.runOwner?.attemptId]);
});

test("a cancel of a restored task that cannot be saved does not stop its command", async (t) => {
	const { run, first, hooks, shared } = await startAndRestore(t);
	const { tasks: [{ id }] } = await shared.read();
	hooks.mutated = () => { throw new Error("disk full"); };
	await assert.rejects(first.call("cancel_scheduled_task", { id }), /disk full/);
	delete hooks.mutated;
	await first.refresh();
	assert.equal(run.stopped, false);
	run.finish();
	await first.settle();
	assert.deepEqual(history(await shared.read()), [["success", "delivered"]]);
});

test("another Pi can stop a command through a restored task that was claimed again", async (t) => {
	const { shared, run, first } = await startAndRestore(t);
	await first.refresh();
	await shared.store.transact((tasks) => { core.cancelScheduledTask(tasks, tasks[0].id); });
	await first.refresh();
	assert.equal(run.stopped, true);
	await first.settle();
	assert.deepEqual(history(await shared.read()), [["cancelled", "not-requested"]]);
});

// Starts a command and restores a state without its task. The id is its task's.
async function startAndLoseTask(t, input, options) {
	const shared = await sharedState(t, { revision: 40, tasks: [makeTask({ ...SHELL, name: "lost", scope: "global", ...input })] });
	const { run, first } = await startCommand(shared, options);
	const { tasks: [{ id }] } = await shared.read();
	await shared.write({ revision: 5, tasks: [makeTask({ message: "restored" })] });
	await first.refresh();
	return { shared, run, first, id };
}

test("a command whose task the state no longer lists is listed until it ends", async (t) => {
	const { run, first, id } = await startAndLoseTask(t);
	const listed = async () => (await first.call("list_scheduled_tasks", {})).content[0].text;
	assert.match(await listed(), new RegExp(`${id} lost .*status=running`));
	assert.match(await listed(), /restored/);
	run.finish();
	await first.settle();
	assert.doesNotMatch(await listed(), /lost/);
});

for (const [name, stop] of Object.entries({
	"the cancel tool": async (h, id) => (await h.call("cancel_scheduled_task", { id })).content[0].text,
	"the remove tool": async (h, id) => (await h.call("manage_scheduled_task", { action: "remove", id: id.slice(0, -1) })).content[0].text,
	"/schedule-cancel": async (h, id) => { const notices = notified(h); await h.commands["schedule-cancel"].handler(id, h.context); return notices[0]; },
	"/schedule-remove": async (h, id) => { const notices = notified(h); await h.commands["schedule-remove"].handler(id, h.context); return notices[0]; },
})) test(`${name} stops a command whose task the state no longer lists`, async (t) => {
	const { shared, run, first, id } = await startAndLoseTask(t);
	const before = await shared.read();
	const text = await stop(first, id);
	assert.match(text, new RegExp(`(Cancelled|remove|Removed) scheduled task ${id}`, "i"));
	assert.equal(run.stopped, true);
	await first.settle();
	assert.deepEqual((await shared.read()).tasks, before.tasks);
	assert.equal(first.turns().length, 0);
});

for (const [name, params] of [["cancel_scheduled_task", {}], ["manage_scheduled_task", { action: "remove" }]]) {
	test(`${name} does not stop a command whose task the state no longer lists if it cannot be saved`, async (t) => {
		const hooks = {};
		const { run, first, id } = await startAndLoseTask(t, {}, { hooks });
		hooks.mutated = () => { throw new Error("disk full"); };
		await assert.rejects(first.call(name, { ...params, id }), /disk full/);
		delete hooks.mutated;
		await first.refresh();
		assert.equal(run.stopped, false);
		await first.call(name, { ...params, id });
		assert.equal(run.stopped, true);
	});
}

for (const [name, remove] of Object.entries({
	"the remove tool": (h, id) => h.call("manage_scheduled_task", { action: "remove", id }),
	"/schedule-remove": (h, id) => { notified(h); return h.commands["schedule-remove"].handler(id, h.context); },
})) test(`${name} also stops the old command of a restored task that has another one`, async (t) => {
	const { shared, run, first } = await startAndRestore(t, {}, { command: "other" });
	await remove(first, (await shared.read()).tasks[0].id);
	assert.equal(run.stopped, true);
	await first.settle();
	assert.deepEqual((await shared.read()).tasks, []);
});

test("only a running command of this session can be stopped without its task", async (t) => {
	const { run, first, id } = await startAndLoseTask(t, { scope: "session" });
	await assert.rejects(first.call("manage_scheduled_task", { action: "enable", id }), /not found/);
	await assert.rejects(first.call("manage_scheduled_task", { action: "remove", id: "unknown" }), /not found/);
	const { getSessionFile } = first.context.sessionManager;
	first.context.sessionManager.getSessionFile = () => `${SESSION}.other`;
	await assert.rejects(first.call("cancel_scheduled_task", { id }), /not found/);
	first.context.sessionManager.getSessionFile = getSessionFile;
	assert.equal(run.stopped, false);
	run.finish();
	await first.settle();
	await assert.rejects(first.call("cancel_scheduled_task", { id }), /not found/);
});

for (const change of [{ enabled: false }, { enabled: false, status: "cancelled" }]) test(`a command is stopped when another Pi ${change.status ?? "disabled"} its restored task before it was claimed again`, async (t) => {
	const { shared, run, first } = await startAndRestore(t);
	await shared.store.transact((tasks) => { Object.assign(tasks[0], change); });
	await first.refresh();
	assert.equal(run.stopped, true);
	await first.settle();
	assert.equal((await shared.read()).tasks[0].runCount, 0);
});

test("a state restored after the command was recorded is not claimed for it", async (t) => {
	const { shared, run, first, hooks, restore } = await startAndRestore(t);
	const seen = [];
	hooks.afterTransact = async ({ tasks }) => {
		seen.push(tasks[0].status);
		if (seen.length === 1) await restore();
	};
	run.finish();
	await until(() => seen.length > 1, "the delivery is saved too");
	assert.deepEqual(seen.slice(0, 2), ["fired", "pending"]);
	await first.stop();
	await first.settle();
});

test("a claim given up because the session changed is not put back", async (t) => {
	const shared = await sharedState(t, { revision: 40, tasks: [makeTask({ ...SHELL, scope: "global" })] });
	const hooks = {};
	const first = await shared.open({ hooks, exec: async () => assert.fail("started") });
	const second = await shared.open({ mode: "print" });
	hooks.afterTransact = async ({ tasks: [task] }) => {
		if (task.status === "running") return first.stop("reload");
		if (task.lastError) await second.start("reload");
	};
	await first.start();
	await until(async () => (await shared.read()).tasks[0].lastError, "given up");
	await first.settle();
	const [task] = (await shared.read()).tasks;
	assert.deepEqual([task.status, task.runOwner], ["pending", undefined]);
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
