"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { until } = require("./helpers/runtime-harness.cjs");
const { DEAD_PID, SESSION, makeTask, sharedState } = require("./helpers/shared-state.cjs");
const { history, SHELL, command, startCommand } = require("./helpers/running-command.cjs");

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
