"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { makeRunning, makeTask, runtime, sleep } = require("./helpers/lifecycle-runtime.cjs");

test("session start tells the user about tasks that were interrupted before completion", async () => {
	const interrupted = makeRunning({ type: "interval", schedule: "1h" });
	const x = await runtime({ tasks: [interrupted], ui: true });
	try {
		await x.h.start();
		assert.deepEqual(x.notes.find(([, level]) => level === "warning"), [
			"Recovered 1 task(s) interrupted before completion; recurring tasks were rescheduled", "warning",
		]);
		const [task] = await x.h.tasks();
		assert.equal(task.runOwner, undefined);
		assert.equal(task.status, "pending");
		assert.ok(x.widgets.some((lines) => lines?.[0] === "⏰ 1 scheduled ▾"));
	} finally { await x.h.close(); }
});

test("recovering without a UI is silent", async () => {
	const x = await runtime({ tasks: [makeRunning({ type: "interval", schedule: "1h" })] });
	try {
		await x.h.start();
		assert.deepEqual(x.notes, []);
		assert.equal((await x.h.tasks())[0].runOwner, undefined);
	} finally { await x.h.close(); }
});

test("a session that ends during start-up never arms timers or the refresh loop", async () => {
	const x = await runtime({ tasks: [makeTask({ due: 3_600_000 })], ui: true });
	x.hook = { at: 1, before: () => x.h.events.session_shutdown({}, x.h.context) };
	try {
		await x.h.start();
		assert.equal(x.live().length, 0);
		assert.equal(x.intervals.length, 0);
	} finally { await x.h.close(); }
});

test("shutdown clears the widget, stops timers and the refresh loop", async () => {
	const x = await runtime({ tasks: [makeTask({ due: 3_600_000, message: "pending" })], ui: true });
	try {
		await x.h.start();
		assert.equal(x.widgets.at(-1)[0], "⏰ 1 scheduled ▾");
		const timer = x.live()[0];
		await x.h.events.session_shutdown({}, x.h.context);
		assert.equal(x.widgets.at(-1), undefined);
		assert.deepEqual(x.statuses, [], "the count lives in the widget, not the footer");
		assert.equal(timer.cleared, true);
	} finally { await x.h.close(); }

	const headless = await runtime();
	try {
		await headless.h.start();
		await headless.h.events.session_shutdown({}, headless.h.context);
		assert.deepEqual(headless.statuses, []);
	} finally { await headless.h.close(); }
});

test("tasks created after the session ended are saved but not armed", async () => {
	const x = await runtime();
	try {
		await x.h.start();
		await x.h.events.session_shutdown({}, x.h.context);
		await x.h.call("schedule_task", { action: "notify", message: "orphan", type: "once", schedule: "1h", scope: "global" });
		assert.equal(x.live().length, 0);
		assert.equal((await x.h.tasks()).length, 1);
	} finally { await x.h.close(); }
});

test("the widget lists upcoming tasks and can be switched off and on", async () => {
	const task = makeTask({ due: 3_600_000, name: "Nightly" });
	task.lastStatus = "success";
	task.runCount = 3;
	const x = await runtime({ tasks: [task], ui: true });
	try {
		await x.h.start();
		const lines = x.widgets.findLast((value) => value);
		assert.equal(lines[0], "⏰ 1 scheduled ▾");
		assert.match(lines[1], /Nightly notify\/once in .* runs=3 last=success/);

		await x.h.commands["schedule-widget"].handler("off", x.h.context);
		assert.equal(x.widgets.at(-1), undefined);
		await x.h.commands["schedule-widget"].handler("on", x.h.context);
		assert.match(x.widgets.at(-1)[1], /Nightly/);
	} finally { await x.h.close(); }
});

test("the widget is cleared when nothing is scheduled", async () => {
	const x = await runtime({ ui: true });
	try {
		await x.h.start();
		assert.equal(x.widgets.at(-1), undefined);
		assert.deepEqual(x.statuses, []);
	} finally { await x.h.close(); }
});

test("a widget tick survives a closed UI and does nothing after the session ends", async () => {
	const x = await runtime({ tasks: [makeTask({ due: 3_600_000 })], ui: true });
	try {
		await x.h.start();
		const tick = x.intervals.find((interval) => interval.delay === 1000);
		await sleep(1100);
		x.h.context.ui.setWidget = () => { throw new Error("UI is closed"); };
		await tick.callback();
		await x.h.settle();

		const calls = [];
		x.h.context.ui.setWidget = (_key, lines) => calls.push(lines);
		await x.h.events.session_shutdown({}, x.h.context);
		calls.length = 0;
		await sleep(1100);
		await tick.callback();
		assert.deepEqual(calls, []);
	} finally { await x.h.close(); }
});

test("timer handles that cannot be unref'd are tolerated", async () => {
	const missing = await runtime({ tasks: [makeTask({ due: 3_600_000 })], ui: true });
	missing.intervalHandle = () => undefined;
	try {
		await missing.h.start();
		await missing.h.events.session_shutdown({}, missing.h.context);
	} finally { await missing.h.close(); }

	const plain = await runtime({ ui: true });
	plain.intervalHandle = () => ({});
	try {
		await plain.h.start();
		await plain.h.events.session_shutdown({}, plain.h.context);
		await plain.h.start();
		await plain.h.start();
	} finally { await plain.h.close(); }
});
