"use strict";

const test = require("node:test");
const { setTimeout: sleep } = require("node:timers/promises");
const assert = require("node:assert/strict");
const core = require("../extensions/scheduler/scheduler-core.cjs");
const { until } = require("./helpers/runtime-harness.cjs");
const { clock, makeTask, sharedState } = require("./helpers/shared-state.cjs");
const { disposition, limitTimer, assertUnclaimed, discover } = require("./helpers/prompt-holds.cjs");

test("a task whose deadline is near runs in time although its turn has to wait", async (t) => {
	for (const type of ["once", "interval"]) await t.test(type, async (t) => {
		const task = makeTask({ action: "prompt", prompt: "overdue", type, due: -1000 });
		task.expiresAt = new Date(Date.now() + 400).toISOString();
		const shared = await sharedState(t, { tasks: [task] });
		const h = await shared.open({ sandbox: limitTimer().sandbox });
		await h.events.input({ type: "input", text: "question", source: "interactive" }, h.context);
		await h.start("resume");
		await sleep(600);
		assert.deepEqual(h.turns(), []);
		await h.events.agent_start({}, h.context);
		await h.events.agent_settled({}, h.context);
		await until(() => h.turns().length === 1, "sent although the deadline has passed");
	});
});

test("a task that waits runs once its deadline comes near", async (t) => {
	let ahead = 0;
	const task = makeTask({ action: "prompt", prompt: "overdue", due: -1000 });
	task.expiresAt = new Date(Date.now() + 60_000).toISOString();
	const shared = await sharedState(t, { tasks: [task] });
	const h = await shared.open({ sandbox: { Date: clock(() => ahead) } });
	await h.start("startup");
	await sleep(30);
	await h.refresh();
	await sleep(30);
	assertUnclaimed((await shared.read()).tasks[0]);
	ahead = 50_000;
	await h.refresh();
	await until(async () => disposition((await shared.read()).tasks[0]) === "pending", "claimed, and its wake waits");
	assert.deepEqual(h.turns(), []);
});

test("a task that another Pi runs in the meantime is not run again after the wait", async (t) => {
	const shared = await sharedState(t, { tasks: [makeTask({ action: "prompt", prompt: "overdue", scope: "global", due: -1000 })] });
	const limit = limitTimer();
	const h = await shared.open({ sandbox: limit.sandbox });
	await h.start("startup");
	await sleep(30);
	await shared.store.transact((tasks) => {
		core.markScheduledTaskRunning(tasks, tasks[0].id, new Date(), { runOwner: { pid: process.pid, attemptId: "other", sessionFile: "/other.jsonl" } });
		core.markScheduledTaskCompleted(tasks, tasks[0].id, new Date(), { attemptId: "other", wakeDisposition: "delivered" });
	});
	await discover(h, "startup");
	limit.expire();
	await sleep(50);
	await h.refresh();
	await sleep(50);
	assert.deepEqual(h.turns(), []);
	assert.equal((await shared.read()).tasks[0].history.length, 1);
});

test("other tasks run during the launch", async (t) => {
	const shared = await sharedState(t, { tasks: [makeTask({ action: "message", message: "note", triggerTurn: false, due: -1000 })] });
	const h = await shared.open();
	await h.start("startup");
	await until(async () => (await shared.read()).tasks[0].status === "fired", "message shown");
});
