"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { DEAD_PID, iso, makeTask, runtime } = require("./helpers/lifecycle-runtime.cjs");

async function heldWakeRuntime(options = {}) {
	let idle = false;
	const x = await runtime({ tasks: [makeTask({ action: "prompt", prompt: "wake up", due: -1000 })], ...options });
	x.h.context.isIdle = () => idle;
	await x.h.start();
	await x.fire(x.live()[0]);
	return x;
}

test("shutdown marks wakes that were still held as session-suppressed", async () => {
	const x = await heldWakeRuntime();
	try {
		assert.equal((await x.h.tasks())[0].history[0].wakeDisposition, "pending");
		await x.h.events.session_shutdown({}, x.h.context);
		const [task] = await x.h.tasks();
		assert.equal(task.history[0].wakeDisposition, "session-suppressed");
		assert.equal(task.result.wakeDisposition, "session-suppressed");
		assert.deepEqual(x.errors, []);
		assert.equal(x.h.wakes.length, 0);
	} finally { await x.h.close(); }
});

test("shutdown reports, but survives, a failure to persist suppressed wakes", async () => {
	const x = await heldWakeRuntime();
	try {
		x.failWrites = true;
		await x.h.events.session_shutdown({}, x.h.context);
		assert.deepEqual(x.errors, ["Failed to mark held scheduled wakes suppressed on shutdown: store unavailable"]);
	} finally { await x.h.close(); }
});

test("shutdown cancels a wake drain that was waiting for the session to settle", async () => {
	const x = await heldWakeRuntime();
	try {
		x.h.context.isIdle = () => true;
		await x.h.events.agent_settled({}, x.h.context);
		const drain = x.live().find((timer) => timer.delay === 0);
		assert.ok(drain, "a drain is scheduled once the session is idle");
		await x.h.events.session_shutdown({}, x.h.context);
		assert.equal(drain.cleared, true);
		assert.equal(x.h.wakes.length, 0);
		assert.equal((await x.h.tasks())[0].history[0].wakeDisposition, "session-suppressed");
	} finally { await x.h.close(); }
});

test("shutdown immediately after claiming a durable wake suppresses it before dispatch", async () => {
	const task = makeTask({ action: "prompt", prompt: "held" });
	const x = await runtime({ tasks: [task] });
	try {
		await x.edit(state => {
			state.pendingWakes = [{
				taskId: task.id, attemptId: "completed", pid: DEAD_PID,
				sessionFile: x.h.context.sessionManager.getSessionFile(), action: "prompt", content: "held", createdAt: iso(0),
			}];
		});
		x.hook = { at: 2, after: () => x.h.events.session_shutdown({}, x.h.context) };
		await x.h.start();
		assert.deepEqual(JSON.parse(await fs.readFile(x.h.stateFile, "utf8")).pendingWakes, []);
		assert.equal(x.live().length, 0);
		assert.equal(x.h.wakes.length, 0);
	} finally { await x.h.close(); }
});

test("a stale refresh cannot claim a wake after the session ends while waiting for the lock", async () => {
	const task = makeTask({ action: "prompt", prompt: "held" });
	const x = await runtime({ tasks: [task] });
	try {
		await x.h.start();
		await x.edit(state => {
			state.pendingWakes = [{
				taskId: task.id, attemptId: "completed", pid: DEAD_PID,
				sessionFile: x.h.context.sessionManager.getSessionFile(), action: "prompt", content: "held", createdAt: iso(0),
			}];
		});
		x.hook = { at: x.txCount + 1, before: () => x.h.events.session_shutdown({}, x.h.context) };
		await x.refresh();
		assert.equal(JSON.parse(await fs.readFile(x.h.stateFile, "utf8")).pendingWakes[0].pid, DEAD_PID);
		assert.equal(x.h.wakes.length, 0);
	} finally { await x.h.close(); }
});

test("a new session suppresses outbox records this process left behind without holding them", async () => {
	const task = makeTask({ action: "prompt", prompt: "held" });
	const x = await runtime({ tasks: [task], overrides: { randomUUID: () => "this-instance" } });
	try {
		const sessionFile = x.h.context.sessionManager.getSessionFile();
		const wake = { taskId: task.id, attemptId: "leaked", instanceId: "this-instance", pid: process.pid, sessionFile, action: "prompt", content: "held", createdAt: iso(0) };
		await x.edit(state => {
			state.tasks[0].history = [{
				attemptId: "leaked", startedAt: iso(-2000), completedAt: iso(-1000), durationMs: 1000,
				outcome: { status: "success" }, wakeDisposition: "pending",
			}];
			state.pendingWakes = [wake, { ...wake, attemptId: "other-process", pid: process.ppid }];
		});
		await x.h.start();
		const state = JSON.parse(await fs.readFile(x.h.stateFile, "utf8"));
		assert.deepEqual(state.pendingWakes.map(item => item.attemptId), ["other-process"]);
		assert.equal(state.tasks[0].history[0].wakeDisposition, "session-suppressed");
		assert.equal(x.h.wakes.length, 0);
	} finally { await x.h.close(); }
});

test("a store failure while recovering wakes does not stop the session from starting", async () => {
	const task = makeTask({ action: "prompt", prompt: "held" });
	const x = await runtime({ tasks: [task] });
	try {
		await x.edit(state => {
			state.pendingWakes = [{
				taskId: task.id, attemptId: "completed", pid: DEAD_PID,
				sessionFile: x.h.context.sessionManager.getSessionFile(), action: "prompt", content: "held", createdAt: iso(0),
			}];
		});
		x.hook = { at: 2, before: () => { throw x.failure(); } };
		await x.h.start();
		assert.match(x.errors.join("\n"), /Failed to recover pending scheduled wakes: store unavailable/);
		assert.ok(x.intervals.some(interval => interval.delay === 5000), "refresh loop started");
		assert.equal(x.live().length, 1);
		await x.refresh();
		assert.equal(JSON.parse(await fs.readFile(x.h.stateFile, "utf8")).pendingWakes[0].pid, process.pid);
	} finally { await x.h.close(); }
});

test("a new session expires wakes older than seven days even when their PID looks alive", async () => {
	const task = makeTask({ action: "prompt", prompt: "held" });
	const x = await runtime({ tasks: [task] });
	try {
		const DAY = 24 * 60 * 60_000;
		const wake = { taskId: task.id, pid: DEAD_PID, sessionFile: "/never/resumed.jsonl", action: "prompt", content: "old" };
		await x.edit(state => {
			state.tasks[0].result = { attemptId: "stale", wakeDisposition: "pending" };
			state.tasks[0].history = [{
				attemptId: "stale", startedAt: iso(-8 * DAY), completedAt: iso(-8 * DAY), durationMs: 0,
				outcome: { status: "success" }, wakeDisposition: "pending",
			}];
			state.pendingWakes = [
				{ ...wake, attemptId: "stale", createdAt: iso(-7 * DAY - 60_000) },
				// A dead owner's PID may now belong to an unrelated process.
				{ ...wake, attemptId: "reused-pid", pid: process.ppid, createdAt: iso(-30 * DAY) },
				{ ...wake, attemptId: "recent", createdAt: iso(-7 * DAY + 60_000) },
			];
		});
		await x.h.start();
		const state = JSON.parse(await fs.readFile(x.h.stateFile, "utf8"));
		assert.deepEqual(state.pendingWakes.map(item => item.attemptId), ["recent"]);
		assert.equal(state.tasks[0].result.wakeDisposition, "expired");
		await x.h.start();
		assert.equal((await x.h.tasks())[0].history[0].wakeDisposition, "expired");
	} finally { await x.h.close(); }
});
