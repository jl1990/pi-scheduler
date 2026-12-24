"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { until } = require("./helpers/runtime-harness.cjs");
const { deferred, makeTask, runtime } = require("./helpers/lifecycle-runtime.cjs");

test("background failures are shown in the UI while the session is active", async () => {
	const x = await runtime({ tasks: [makeTask({ due: -1000 })], ui: true });
	try {
		await x.h.start();
		const [timer] = x.live();
		x.failWrites = true;
		await x.fire(timer);
		const failure = x.notes.find(([message]) => /failed: store unavailable/.test(message));
		assert.ok(failure, "the error reaches the UI");
		assert.equal(failure[1], "error");
		assert.deepEqual(x.errors, []);
	} finally { await x.h.close(); }
});

test("background failures without a UI go to the console, and the next refresh re-arms the task", async () => {
	const task = makeTask({ due: -1000, message: "retry me" });
	const x = await runtime({ tasks: [task] });
	try {
		await x.h.start();
		x.failWrites = true;
		const [timer] = x.live();
		await x.fire(timer);
		assert.match(x.errors.join("\n"), new RegExp(`Scheduled task ${task.id} failed: store unavailable`));
		assert.equal(x.live().length, 0);

		x.failWrites = false;
		await x.refresh();
		assert.equal(x.live().length, 1, "a successful refresh retries detached work even with an unchanged revision");
		await x.fire(x.live()[0]);
		assert.deepEqual(x.scheduled(), ["🔔 retry me"]);
		assert.equal((await x.h.tasks())[0].status, "fired");
	} finally { await x.h.close(); }
});

test("background failures after the session changed go to the console even with a UI", async () => {
	const task = makeTask({ due: -1000 });
	const x = await runtime({ tasks: [task], ui: true });
	try {
		await x.h.start();
		const [timer] = x.live();
		x.hook = {
			at: x.txCount + 1,
			before: async () => {
				await x.h.events.session_shutdown({}, x.h.context);
				x.failWrites = true;
				throw new Error("store unavailable");
			},
		};
		await x.fire(timer);
		assert.match(x.errors.join("\n"), /failed: store unavailable/);
		assert.deepEqual(x.notes.filter(([message]) => /failed/.test(message)), []);
	} finally { await x.h.close(); }
});

test("an attempt whose failure could not be saved is recovered by the next refresh", async () => {
	const task = makeTask({ action: "notify", due: -1000 });
	const x = await runtime({ tasks: [task], ui: true });
	x.h.context.ui.notify = (message, level) => {
		x.notes.push([message, level]);
		if (level === "info") {
			x.failWrites = true;
			throw new Error("ui exploded");
		}
	};
	try {
		await x.h.start();
		await x.fire(x.live()[0]);
		let [stuck] = await x.h.tasks();
		assert.equal(stuck.status, "running", "the claim was saved but its outcome could not be");
		assert.match(x.notes.at(-1)[0], /failed: store unavailable/);

		x.failWrites = false;
		await x.refresh();
		[stuck] = await x.h.tasks();
		assert.notEqual(stuck.status, "running");
		assert.equal(stuck.runOwner, undefined);
		assert.equal(stuck.lastError, "Scheduled task was interrupted before completion");
		assert.equal(stuck.history.at(-1).outcome.status, "interrupted");
		await x.refresh();
		assert.equal((await x.h.tasks())[0].history.length, 1, "recovery happens once");
	} finally { await x.h.close(); }
});

test("the refresh loop reports failures in the UI and stays silent without one", async () => {
	const withUi = await runtime({ ui: true });
	try {
		await withUi.h.start();
		withUi.failReads = true;
		await withUi.refresh();
		assert.deepEqual(withUi.notes.at(-1), ["Scheduler state refresh failed: store unavailable", "error"]);
	} finally { await withUi.h.close(); }

	const headless = await runtime();
	try {
		await headless.h.start();
		headless.failReads = true;
		await headless.refresh();
		assert.deepEqual(headless.errors, []);
	} finally { await headless.h.close(); }
});

test("a refresh after shutdown does not touch the store", async () => {
	const x = await runtime();
	try {
		await x.h.start();
		await x.h.events.session_shutdown({}, x.h.context);
		const reads = x.reads;
		await x.refresh();
		assert.equal(x.reads, reads);
	} finally { await x.h.close(); }
});

test("a refresh arms tasks created by another process", async () => {
	const x = await runtime();
	try {
		await x.h.start();
		assert.equal(x.live().length, 0);
		await x.edit((state) => {
			state.revision = 50;
			state.tasks.push(makeTask({ due: 3_600_000, message: "external" }));
		});
		await x.refresh();
		assert.equal(x.live().length, 1);
		await x.refresh();
		assert.equal(x.live().length, 1, "an unchanged revision is not rearmed");
	} finally { await x.h.close(); }
});

test("after a result with an older revision than the installed one, the file is read again", async () => {
	const x = await runtime();
	try {
		await x.h.start();
		x.staleRevisions = true;
		await x.h.call("schedule_task", { action: "notify", message: "stale", type: "once", schedule: "1h", scope: "global" });
		assert.equal(x.live().length, 1, "the task is armed from the new read");
		x.staleRevisions = false;
		await x.h.call("schedule_task", { action: "notify", message: "fresh", type: "once", schedule: "1h", scope: "global" });
		assert.equal(x.live().length, 2);
	} finally { await x.h.close(); }
});

test("installing a newer snapshot aborts a running shell that was disabled elsewhere", async () => {
	const task = makeTask({ action: "shell", command: "long", due: -1000 });
	const gate = deferred();
	let signal;
	const x = await runtime({
		tasks: [task],
		exec: (_cmd, _args, options) => { signal = options.signal; return gate.promise; },
	});
	try {
		await x.h.start();
		x.timers[0].fired = true;
		x.timers[0].callback();
		await until(() => signal, "command started");
		assert.equal(signal.aborted, false);
		await x.edit((state) => {
			state.revision = 99;
			state.tasks[0].enabled = false;
		});
		// The running command keeps the harness busy, so tick without draining.
		await x.intervals.findLast((interval) => interval.delay === 5000).callback();
		assert.equal(signal.aborted, true);
		gate.resolve({ code: 0, stdout: "", stderr: "", killed: false });
	} finally { await x.h.close(); }
});

test("errors that are not Error objects are still reported readably", async () => {
	const withUi = await runtime({ ui: true });
	try {
		await withUi.h.start();
		withUi.failReads = true;
		withUi.failure = () => "plain refresh failure";
		await withUi.refresh();
		assert.deepEqual(withUi.notes.at(-1), ["Scheduler state refresh failed: plain refresh failure", "error"]);
	} finally { await withUi.h.close(); }

	const task = makeTask({ due: -1000 });
	const background = await runtime({ tasks: [task] });
	try {
		await background.h.start();
		background.failWrites = true;
		background.failure = () => "plain background failure";
		await background.fire(background.live()[0]);
		assert.ok(background.errors.includes(`Scheduled task ${task.id} failed: plain background failure`));
	} finally { await background.h.close(); }
});

test("a refresh from a context Pi has already invalidated is a no-op", async () => {
	const x = await runtime();
	try {
		await x.h.start();
		const reads = x.reads;
		x.h.context.isIdle = () => { throw new Error("stale context"); };
		await x.refresh();
		assert.equal(x.reads, reads);
	} finally { await x.h.close(); }
});
