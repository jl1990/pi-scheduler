"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { until } = require("./helpers/runtime-harness.cjs");
const { deferred, iso, makeTask, runtime, sleep } = require("./helpers/lifecycle-runtime.cjs");

const CLAIM_REFUSALS = {
	"was removed": (state) => { state.tasks = []; },
	"was disabled": (state) => { state.tasks[0].enabled = false; },
	"is no longer pending": (state) => { state.tasks[0].status = "cancelled"; },
	"has a stop request": (state) => { state.tasks[0].runOwner = { pid: process.pid, attemptId: "x", stopRequested: true }; },
	"moved to another session": (state) => {
		state.tasks[0].scope = "session";
		state.tasks[0].sessionFile = "/elsewhere.jsonl";
	},
	"is not due yet": (state) => { state.tasks[0].nextRun = state.tasks[0].dueAt = iso(3_600_000); },
};

for (const [reason, mutate] of Object.entries(CLAIM_REFUSALS)) {
	test(`a due timer does not run a task that ${reason}`, async () => {
		const x = await runtime({ tasks: [makeTask({ due: -1000, message: "must not run" })] });
		try {
			await x.h.start();
			const [timer] = x.live();
			await x.edit(mutate);
			await x.fire(timer);
			assert.deepEqual(x.scheduled(), []);
			const tasks = await x.h.tasks();
			assert.ok(tasks.every((task) => task.runCount === 0));
			assert.ok(tasks.every((task) => task.status !== "running" && task.status !== "fired"));
		} finally { await x.h.close(); }
	});
}

test("a task that reached its expiry before it could be claimed expires instead of running", async () => {
	const task = makeTask({ due: -1000, message: "too late" });
	task.expiresAt = iso(150);
	const x = await runtime({ tasks: [task] });
	try {
		await x.h.start();
		const fireTimer = x.live().find((timer) => timer.delay === 0);
		await sleep(200);
		await x.fire(fireTimer);
		assert.deepEqual(x.scheduled(), []);
		const [expired] = await x.h.tasks();
		assert.equal(expired.status, "expired");
		assert.equal(expired.runCount, 0);
	} finally { await x.h.close(); }
});

test("a claimed notify task whose session ended is returned to pending without running", async () => {
	const x = await runtime({ tasks: [makeTask({ due: -1000, message: "never shown" })], ui: true });
	try {
		await x.h.start();
		const [timer] = x.live();
		x.hook = { at: x.txCount + 1, after: () => x.h.events.session_shutdown({}, x.h.context) };
		await x.fire(timer);
		const [task] = await x.h.tasks();
		assert.equal(task.status, "pending");
		assert.equal(task.lastStatus, "error");
		assert.equal(task.lastError, "Scheduled task start was cancelled because the Pi session changed");
		assert.equal(task.runOwner, undefined);
		assert.equal(task.startedAt, undefined);
		assert.deepEqual(x.scheduled(), []);
		assert.deepEqual(x.notes.filter(([message]) => /never shown/.test(message)), []);
	} finally { await x.h.close(); }
});

test("a claimed shell task that was stopped while its session ended is completed without running", async () => {
	let ran = 0;
	const x = await runtime({
		tasks: [makeTask({ action: "shell", command: "danger", due: -1000 })],
		exec: async () => { ran++; return { code: 0, stdout: "", stderr: "" }; },
	});
	try {
		await x.h.start();
		const [timer] = x.live();
		x.hook = {
			at: x.txCount + 1,
			after: async () => {
				await x.edit((state) => { state.tasks[0].enabled = false; });
				await x.h.events.session_shutdown({}, x.h.context);
			},
		};
		await x.fire(timer);
		assert.equal(ran, 0);
		const [task] = await x.h.tasks();
		assert.equal(task.runOwner, undefined);
		assert.notEqual(task.status, "running");
		assert.equal(task.history.length, 1);
		assert.equal(task.history[0].wakeDisposition, "not-requested");
		assert.deepEqual(x.scheduled(), []);
	} finally { await x.h.close(); }
});

test("a failing action is recorded and published as a warning message with a UI notification", async () => {
	const task = makeTask({ due: -1000, message: "boom" });
	const x = await runtime({ tasks: [task], ui: true });
	x.h.context.ui.notify = (message, level) => {
		x.notes.push([message, level]);
		if (level === "info") throw new Error("ui exploded");
	};
	try {
		await x.h.start();
		await x.fire(x.live()[0]);
		const [failed] = await x.h.tasks();
		assert.equal(failed.status, "failed");
		assert.equal(failed.lastError, "ui exploded");
		assert.deepEqual(x.scheduled(), [`⚠️ Scheduled task ${task.id} failed: ui exploded`]);
		assert.deepEqual(x.notes.at(-1), [`Scheduled task ${task.id} failed: ui exploded`, "error"]);
	} finally { await x.h.close(); }
});

test("a failing command without a UI is still published as a message", async () => {
	const task = makeTask({ action: "shell", command: "bad", due: -1000 });
	const x = await runtime({ tasks: [task], exec: async () => { throw new Error("spawn failed"); } });
	try {
		await x.h.start();
		await x.fire(x.live()[0]);
		assert.deepEqual(x.scheduled(), [`⚠️ Scheduled task ${task.id} failed: spawn failed`]);
		assert.equal((await x.h.tasks())[0].lastError, "spawn failed");
	} finally { await x.h.close(); }
});

test("the failure of a command that was edited while running is not published for the replacement", async () => {
	const task = makeTask({ action: "shell", command: "old", due: -1000 });
	const gate = deferred();
	let started = false;
	const x = await runtime({ tasks: [task], exec: () => { started = true; return gate.promise; } });
	try {
		await x.h.start();
		x.live()[0].fired = true;
		x.timers[0].callback();
		await until(() => started, "command started");
		await x.h.call("manage_scheduled_task", { action: "update", id: task.id, command: "replacement", schedule: "1h" });
		gate.reject(new Error("old command crashed"));
		await x.h.settle();
		assert.deepEqual(x.scheduled(), []);
		const [persisted] = await x.h.tasks();
		assert.equal(persisted.command, "replacement");
		assert.notEqual(persisted.status, "running");
	} finally { await x.h.close(); }
});

test("a shell command is not started when the state no longer lists its attempt", async () => {
	let ran = 0;
	const x = await runtime({
		tasks: [makeTask({ action: "shell", command: "check", due: -1000 })],
		exec: async () => { ran++; return { code: 0, stdout: "", stderr: "" }; },
	});
	try {
		await x.h.start();
		const before = await x.h.tasks();
		x.hook = {
			at: x.txCount + 1,
			// A backup is restored right after the claim, and a refresh reads it.
			after: async () => {
				await x.edit((state) => { state.tasks = before; });
				await x.intervals.findLast((interval) => interval.delay === 5000).callback();
			},
		};
		await x.fire(x.live()[0]);
		assert.equal(ran, 0);
		assert.equal((await x.h.tasks())[0].status, "pending");
	} finally { await x.h.close(); }
});

test("nothing is cancelled or completed for an attempt another process already took over", async () => {
	const x = await runtime({ tasks: [makeTask({ due: -1000, message: "taken over" })] });
	try {
		await x.h.start();
		const [timer] = x.live();
		x.hook = {
			at: x.txCount + 1,
			after: async () => {
				await x.edit((state) => { delete state.tasks[0].runOwner; });
				await x.h.events.session_shutdown({}, x.h.context);
			},
		};
		await x.fire(timer);
		const [task] = await x.h.tasks();
		assert.equal(task.status, "running", "the foreign record is left untouched");
		assert.equal(task.lastError, undefined);
	} finally { await x.h.close(); }
});

test("a failure from an attempt that lost ownership is not recorded or published", async () => {
	const gate = deferred();
	let started = false;
	const x = await runtime({
		tasks: [makeTask({ action: "shell", command: "slow", due: -1000 })],
		exec: () => { started = true; return gate.promise; },
	});
	try {
		await x.h.start();
		x.timers[0].fired = true;
		x.timers[0].callback();
		await until(() => started, "command started");
		await x.edit((state) => { state.tasks[0].runOwner.attemptId = "other"; });
		gate.reject(new Error("late failure"));
		await x.h.settle();
		assert.deepEqual(x.scheduled(), []);
		const [task] = await x.h.tasks();
		assert.equal(task.status, "running");
		assert.equal(task.lastError, undefined);
	} finally { await x.h.close(); }
});
