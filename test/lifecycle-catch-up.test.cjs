"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { iso, makeCron, runtime } = require("./helpers/lifecycle-runtime.cjs");

test("missed cron runs are caught up at session start, announced in the UI and fired for the missed occurrence", async () => {
	const task = makeCron({ message: "missed" });
	const missed = task.nextRun;
	const x = await runtime({ tasks: [task], ui: true });
	try {
		await x.h.start();
		await x.h.settle();
		assert.ok(x.notes.some(([message, level]) => level === "info"
			&& message === "Catching up 1 missed cron task(s) (window 24h, limit 5)"));
		assert.deepEqual(x.scheduled(), ["🔔 missed"]);
		const [persisted] = await x.h.tasks();
		assert.equal(persisted.runCount, 1);
		assert.equal(persisted.status, "pending", "a recurring task stays armed");
		assert.ok(Date.parse(persisted.nextRun) > Date.now());
		assert.ok(Date.parse(persisted.history[0].startedAt ?? persisted.startedAt ?? iso(0)) >= Date.parse(missed));
	} finally { await x.h.close(); }
});

test("catch-up without a UI fires silently and does nothing when no cron run was missed", async () => {
	const missed = await runtime({ tasks: [makeCron({ message: "quiet" })] });
	try {
		await missed.h.start();
		await missed.h.settle();
		assert.deepEqual(missed.scheduled(), ["🔔 quiet"]);
	} finally { await missed.h.close(); }

	const none = await runtime({ tasks: [makeCron({ due: 3_600_000 })], ui: true });
	try {
		await none.h.start();
		await none.h.settle();
		assert.deepEqual(none.scheduled(), []);
		assert.deepEqual(none.notes.filter(([message]) => /Catching up/.test(message)), []);
	} finally { await none.h.close(); }
});

test("catch-up does nothing when the session ends while missed runs are being selected", async () => {
	const x = await runtime({ tasks: [makeCron()], ui: true });
	x.afterSelect = () => { x.h.events.session_shutdown({}, x.h.context); };
	try {
		await x.h.start();
		await x.h.settle();
		assert.deepEqual(x.notes.filter(([message]) => /Catching up/.test(message)), []);
		assert.deepEqual(x.scheduled(), []);
		assert.equal((await x.h.tasks())[0].runCount, 0);
	} finally { await x.h.close(); }
});

test("a catch-up occurrence is not fired when another process already moved the task's next run", async () => {
	const x = await runtime({ tasks: [makeCron({ message: "raced" })] });
	x.hook = {
		at: 2,
		before: () => x.edit((state) => {
			state.tasks[0].nextRun = state.tasks[0].dueAt = iso(-60_000);
		}),
	};
	try {
		await x.h.start();
		await x.h.settle();
		assert.deepEqual(x.scheduled(), []);
		assert.equal((await x.h.tasks())[0].runCount, 0);
	} finally { await x.h.close(); }
});

test("a session change right after claiming a catch-up run puts the task back and stops further catch-up", async () => {
	const first = makeCron({ message: "first", due: -12 * 60_000 });
	const second = makeCron({ message: "second", due: -22 * 60_000 });
	const x = await runtime({ tasks: [first, second], ui: true });
	x.hook = { at: 2, after: () => x.h.events.session_shutdown({}, x.h.context) };
	try {
		await x.h.start();
		await x.h.settle();
		const tasks = await x.h.tasks();
		const claimed = tasks.find((task) => task.id === first.id);
		assert.equal(claimed.status, "pending");
		assert.equal(claimed.lastStatus, "error");
		assert.equal(claimed.lastError, "Scheduled task start was cancelled because the Pi session changed");
		assert.equal(claimed.runOwner, undefined);
		assert.equal(claimed.startedAt, undefined);
		assert.equal(claimed.runCount, 0);
		const other = tasks.find((task) => task.id === second.id);
		assert.equal(other.runCount, 0);
		assert.equal(other.lastError, undefined);
		assert.deepEqual(x.scheduled(), []);
	} finally { await x.h.close(); }
});
