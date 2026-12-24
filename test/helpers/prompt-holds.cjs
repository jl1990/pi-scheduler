"use strict";

const { setTimeout: sleep } = require("node:timers/promises");
const assert = require("node:assert/strict");
const { DEAD_PID, SESSION, makeTask, makeRunning, sharedState } = require("./shared-state.cjs");

const disposition = (task) => task.history?.at(-1)?.wakeDisposition;
const interrupted = () => makeRunning({ action: "shell", command: "deploy", wakeOn: "always", followUpPrompt: "Check the deploy." });
const cron = (input) => makeTask({ type: "cron", schedule: "*/5 * * * *", due: -12 * 60_000, ...input });

function savedWake(task) {
	const at = new Date().toISOString();
	task.history = [{ attemptId: "saved", startedAt: at, completedAt: at, durationMs: 0, outcome: { status: "success" }, wakeDisposition: "pending" }];
	return { taskId: task.id, attemptId: "saved", pid: DEAD_PID, sessionFile: SESSION, action: "prompt", content: "saved wake", createdAt: at };
}

// Timers run in real time, except the limits of a hold, which the test fires itself.
function limitTimer() {
	const armed = [];
	return {
		armed,
		expire: () => armed.pop().callback(),
		sandbox: {
			setTimeout(callback, delay) {
				if (!(delay > 2_000 && delay <= 3_000) && !(delay > 10_000 && delay <= 30_000)) return setTimeout(callback, delay);
				const handle = { callback, delay };
				armed.push(handle);
				return handle;
			},
			clearTimeout(handle) {
				if (armed.includes(handle)) armed.splice(armed.indexOf(handle), 1);
				else clearTimeout(handle);
			},
		},
	};
}

// Not claimed, so that the next session still has it if this one ends first.
function assertUnclaimed(task) {
	assert.equal(task.status, "pending");
	assert.equal(task.history, undefined);
	assert.ok(Date.parse(task.nextRun) < Date.now(), "it is due");
}

async function promptTask(t) {
	const shared = await sharedState(t);
	const limit = limitTimer();
	const h = await shared.open({ sandbox: limit.sandbox });
	await h.start();
	return {
		h, limit, shared,
		fire: async () => {
			await h.call("schedule_task", { action: "prompt", prompt: "wake", schedule: "0.01s" });
			await sleep(50);
		},
	};
}

// Pi sends the prompt of its command line some time after session_start.
async function launched(t, sandbox = {}) {
	const saved = makeTask({ action: "prompt", prompt: "saved wake", type: "interval" });
	const overdue = makeTask({ action: "prompt", prompt: "overdue", due: -1000 });
	const shared = await sharedState(t, { tasks: [interrupted(), saved, overdue], pendingWakes: [savedWake(saved)] });
	const limit = limitTimer();
	const h = await shared.open({ sandbox: { ...limit.sandbox, ...sandbox } });
	// The first wake makes Pi busy.
	h.context.isIdle = () => h.turns().length === 0;
	await h.start("startup");
	await sleep(30);
	await h.refresh();
	await sleep(20);
	assert.deepEqual(h.turns(), [], "a turn now makes Pi reject the user's first prompt");
	assertUnclaimed((await shared.read()).tasks[2]);
	return { h, limit };
}

const discover = (h, reason, context = h.context) => h.events.resources_discover({ type: "resources_discover", cwd: h.context.cwd, reason }, context);

async function reloading(t, sandbox = {}) {
	const shared = await sharedState(t, { tasks: [makeTask({ action: "prompt", prompt: "overdue", due: -1000 })] });
	const limit = limitTimer();
	const open = async (context) => {
		const h = await shared.open({ sandbox: { ...limit.sandbox, ...sandbox } });
		if (context) h.context.sessionManager = context.sessionManager;
		return h;
	};
	const held = async (h) => {
		await sleep(30);
		await h.refresh();
		await sleep(20);
		assert.deepEqual(h.turns(), [], "a turn now makes Pi reject the user's text");
		assertUnclaimed((await shared.read()).tasks[0]);
	};
	return { limit, open, held };
}

module.exports = { disposition, interrupted, cron, savedWake, limitTimer, assertUnclaimed, promptTask, launched, discover, reloading };
