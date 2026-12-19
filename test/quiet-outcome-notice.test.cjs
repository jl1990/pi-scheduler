"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const core = require("../extensions/scheduler/scheduler-core.cjs");
const { harness, controlledTimers } = require("./helpers/runtime-harness.cjs");

const ROOT = path.resolve(__dirname, "..");

function run(status, exitCode, killed = false) {
	return { attemptId: `a-${Math.random()}`, startedAt: "2026-12-19T10:00:00.000Z", completedAt: "2026-12-19T10:00:01.000Z", durationMs: 1000, outcome: { status, exitCode, killed } };
}

const ok = { ok: true, code: 0, killed: false, command: "check" };
const failed = { ok: false, code: 2, killed: false, command: "check" };
const timedOut = { ok: false, code: null, killed: true, command: "check" };

test("quietShellOutcomeNotice reports only a changed outcome, and a first run only when it fails", () => {
	const task = { id: "task_1", name: "CI watch", action: "shell", type: "interval", command: "check", wakeOn: "never" };
	assert.equal(core.quietShellOutcomeNotice(task, ok), undefined, "first passing run is silent");
	assert.deepEqual(core.quietShellOutcomeNotice(task, failed), {
		level: "warning", message: "Scheduled command CI watch started failing (exit code 2): check",
	});
	assert.deepEqual(core.quietShellOutcomeNotice(task, timedOut), {
		level: "warning", message: "Scheduled command CI watch started failing (timed out/killed): check",
	});

	assert.deepEqual(core.quietShellOutcomeNotice(task, { ok: false, code: null, killed: false, command: "check" }), {
		level: "warning", message: "Scheduled command CI watch started failing (no exit code): check",
	});

	const passing = { ...task, history: [run("success", 0)] };
	assert.equal(core.quietShellOutcomeNotice(passing, ok), undefined);
	assert.equal(core.quietShellOutcomeNotice(passing, failed).level, "warning");

	const failing = { ...task, history: [run("success", 0), run("error", 2)] };
	assert.equal(core.quietShellOutcomeNotice(failing, failed), undefined);
	assert.deepEqual(core.quietShellOutcomeNotice(failing, ok), {
		level: "info", message: "Scheduled command CI watch is passing again: check",
	});
});

test("quietShellOutcomeNotice compares with the last run that finished, skipping interrupted and cancelled ones", () => {
	const task = { id: "task_1", action: "shell", type: "interval", command: "check", wakeOn: "never" };
	const history = [run("error", 1), run("interrupted"), run("cancelled")];
	assert.equal(core.quietShellOutcomeNotice({ ...task, history }, failed), undefined);
	assert.equal(core.quietShellOutcomeNotice({ ...task, history }, ok).level, "info");
	assert.match(core.quietShellOutcomeNotice({ ...task, history }, ok).message, /^Scheduled command task_1 is passing again/);
});

test("quietShellOutcomeNotice reports failure as info when wakeOn is success, where failing is the waiting state", () => {
	const task = { id: "task_1", action: "shell", type: "interval", command: "check", wakeOn: "success" };
	assert.equal(core.quietShellOutcomeNotice(task, failed).level, "info");
	assert.equal(core.quietShellOutcomeNotice({ ...task, history: [run("success", 0)] }, failed).level, "info");
});

function attachUI(runtime) {
	const notifications = [];
	runtime.context.hasUI = true;
	runtime.context.mode = "rpc";
	runtime.context.ui = {
		notify: (message, level) => notifications.push({ message, level }),
		setWidget: () => {},
		setStatus: () => {},
	};
	return notifications;
}

async function watch(codes, taskInput, { ui = true } = {}) {
	const timers = controlledTimers();
	const queue = [...codes];
	const runtime = await harness(ROOT, async () => {
		const code = queue.shift();
		return { code, stdout: "", stderr: code === 0 ? "" : "boom\n", killed: false };
	}, timers.sandbox);
	const notifications = ui ? attachUI(runtime) : [];
	try {
		await runtime.start();
		await runtime.call("schedule_task", {
			action: "shell", type: "interval", schedule: "0.02s", command: "check", name: "CI watch",
			maxRuns: codes.length, ...taskInput,
		});
		const perRun = [];
		for (let i = 0; i < codes.length; i++) {
			const before = notifications.length;
			await timers.runNext(runtime);
			perRun.push(notifications.slice(before).map((n) => n.level));
		}
		return { perRun, notifications, runtime };
	} finally {
		await runtime.close();
	}
}

test("a quiet watch stays silent while stable and notifies in the UI when it starts failing or recovers", async () => {
	const { perRun, notifications, runtime } = await watch([0, 0, 2, 2, 0], { wakeOn: "never" });
	assert.deepEqual(perRun, [[], [], ["warning"], [], ["info"]]);
	assert.equal(notifications[0].message, "Scheduled command CI watch started failing (exit code 2): check");
	assert.equal(notifications[1].message, "Scheduled command CI watch is passing again: check");
	assert.equal(runtime.messages.length, 0, "outcome notices never enter the session");
	assert.equal(runtime.wakes.length, 0);
});

test("a quiet watch that fails on its first run notifies at once", async () => {
	const { perRun } = await watch([1], { wakeOn: "never" });
	assert.deepEqual(perRun, [["warning"]]);
});

test("a run that wakes the agent gets no outcome notice, but the recovery after it does", async () => {
	const { perRun, runtime } = await watch([0, 2, 0], { wakeOn: "failure", failurePrompt: "Investigate." });
	assert.deepEqual(perRun, [[], [], ["info"]]);
	assert.equal(runtime.wakes.length, 1);
});

test("with wakeOn success a failing quiet run is reported as info", async () => {
	const { perRun, runtime } = await watch([0, 3], { wakeOn: "success", successPrompt: "Deploy finished." });
	assert.deepEqual(perRun, [[], ["info"]], "the passing run wakes; the failure after it is informational");
	assert.equal(runtime.wakes.length, 1);
});

test("a task with quiet false keeps its completion messages and gets no outcome notices", async () => {
	const { notifications, runtime } = await watch([0, 2], { wakeOn: "never", quiet: false });
	assert.deepEqual(notifications.map((n) => n.level), ["info", "info"], "only the start notifications");
	assert.equal(runtime.messages.length, 2);
});

test("explicit quiet true on a one-shot task also gets the outcome notice", async () => {
	const timers = controlledTimers();
	const runtime = await harness(ROOT, async () => ({ code: 5, stdout: "", stderr: "", killed: false }), timers.sandbox);
	const notifications = attachUI(runtime);
	try {
		await runtime.start();
		await runtime.call("schedule_task", { action: "shell", type: "once", schedule: "0.02s", command: "check", quiet: true });
		await timers.runNext(runtime);
		assert.deepEqual(notifications.map((n) => n.level), ["warning"]);
		assert.match(notifications[0].message, /started failing \(exit code 5\): check$/);
		assert.equal(runtime.messages.length, 0);
	} finally {
		await runtime.close();
	}
});

test("without a UI no outcome notice is attempted", async () => {
	const { runtime } = await watch([0, 2], { wakeOn: "never" }, { ui: false });
	assert.equal(runtime.messages.length, 0);
});

test("a UI that throws on the outcome notice does not turn a finished run into a failure", async () => {
	const timers = controlledTimers();
	const runtime = await harness(ROOT, async () => ({ code: 2, stdout: "", stderr: "", killed: false }), timers.sandbox);
	attachUI(runtime);
	const reported = [];
	runtime.context.ui.notify = (message, level) => {
		if (level === "warning") throw new Error("notify broke");
		reported.push({ message, level });
	};
	try {
		await runtime.start();
		await runtime.call("schedule_task", { action: "shell", type: "interval", schedule: "0.02s", command: "check", wakeOn: "never", maxRuns: 2 });
		await timers.runNext(runtime);
		await new Promise((resolve) => setImmediate(resolve));

		const [task] = await runtime.tasks();
		assert.equal(task.history.length, 1);
		assert.equal(task.history[0].outcome.status, "error");
		assert.equal(task.history[0].outcome.exitCode, 2);
		assert.equal(task.status, "pending", "the task keeps its schedule");
		assert.equal(task.lastError, undefined, "the notice failure is not recorded as a run failure");
		assert.deepEqual(reported.map((n) => n.level), ["error"]);
		assert.match(reported[0].message, /^Failed to show scheduled command task_[a-z0-9_]+ outcome: notify broke$/);
	} finally {
		await runtime.close();
	}
});
