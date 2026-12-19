"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const core = require("../extensions/scheduler/scheduler-core.cjs");
const { harness, controlledTimers } = require("./helpers/runtime-harness.cjs");

const ROOT = path.resolve(__dirname, "..");
const NOW = new Date("2026-12-18T12:00:00Z");

function attachUI(runtime) {
	const notifications = [];
	const widgets = [];
	runtime.context.hasUI = true;
	runtime.context.mode = "rpc";
	runtime.context.ui = {
		notify: (message, level) => notifications.push({ message, level }),
		setWidget: (name, content, options) => widgets.push({ name, content, options }),
		setStatus: () => {},
	};
	return { notifications, widgets };
}

test("isShellTaskQuiet resolves explicit overrides and wakeOn-based defaults", () => {
	assert.equal(core.isShellTaskQuiet({ action: "shell", wakeOn: "always", quiet: true }), true);
	assert.equal(core.isShellTaskQuiet({ action: "shell", wakeOn: "failure", quiet: false }), false);
	assert.equal(core.isShellTaskQuiet({ action: "shell", wakeOn: "never", quiet: false }), false);
	assert.equal(core.isShellTaskQuiet({ action: "shell", wakeOn: "always" }), false);
	assert.equal(core.isShellTaskQuiet({ action: "shell", followUpPrompt: "Check it." }), false);
	assert.equal(core.isShellTaskQuiet({ action: "shell" }), true);
	assert.equal(core.isShellTaskQuiet({ action: "shell", wakeOn: "failure" }), true);
	assert.equal(core.isShellTaskQuiet({ action: "shell", wakeOn: "never" }), true);
	assert.equal(core.isShellTaskQuiet({ action: "shell", wakeOn: "change" }), true);
	assert.equal(core.isShellTaskQuiet({ action: "shell", wakeOn: "success" }), true);
});

test("one-shot shell tasks are not quiet by default because their single completion notice is the only report", () => {
	assert.equal(core.isShellTaskQuiet({ action: "shell", type: "once" }), false);
	assert.equal(core.isShellTaskQuiet({ action: "shell", type: "once", wakeOn: "failure" }), false);
	assert.equal(core.isShellTaskQuiet({ action: "shell", type: "once", wakeOn: "never" }), false);
	assert.equal(core.isShellTaskQuiet({ action: "shell", type: "once", quiet: true }), true);
	assert.equal(core.isShellTaskQuiet({ action: "shell", type: "interval", wakeOn: "failure" }), true);
	assert.equal(core.isShellTaskQuiet({ action: "shell", type: "cron", wakeOn: "never" }), true);
});

test("a one-shot non-waking shell run still reports its start and exit code", async () => {
	const timers = controlledTimers();
	const runtime = await harness(ROOT, async () => ({ code: 0, stdout: "ok\n", stderr: "", killed: false }), timers.sandbox);
	const { notifications } = attachUI(runtime);
	try {
		await runtime.start();
		await runtime.call("schedule_task", { action: "shell", type: "once", schedule: "0.02s", command: "echo once" });
		await timers.runNext(runtime);

		assert.equal(notifications.filter((n) => n.message === "Running scheduled command: echo once").length, 1);
		assert.equal(runtime.wakes.length, 0);
		assert.equal(runtime.messages.length, 1);
		assert.equal(runtime.messages[0].options.triggerTurn, false);
		assert.match(runtime.messages[0].message.content, /finished with exit code 0: echo once/);
	} finally {
		await runtime.close();
	}
});

test("quiet is shell-only on create and update, persists through sanitize, and drops on action change", () => {
	assert.throws(
		() => core.createScheduledTask({ action: "notify", schedule: "5m", message: "hi", quiet: true }, NOW),
		/quiet is only supported for shell/,
	);

	const quietTask = core.createScheduledTask(
		{ action: "shell", schedule: "5m", command: "echo ok", wakeOn: "always", quiet: true },
		NOW,
		() => "task_q",
	);
	assert.equal(quietTask.quiet, true);

	const verboseTask = core.createScheduledTask(
		{ action: "shell", schedule: "5m", command: "echo ok", wakeOn: "failure", quiet: false },
		NOW,
		() => "task_v",
	);
	assert.equal(verboseTask.quiet, false);

	const defaultTask = core.createScheduledTask(
		{ action: "shell", schedule: "5m", command: "echo ok", wakeOn: "failure" },
		NOW,
		() => "task_d",
	);
	assert.equal(defaultTask.quiet, undefined);

	const sanitized = core.sanitizeTasks([
		quietTask,
		verboseTask,
		defaultTask,
		{ ...defaultTask, id: "task_bad", quiet: "yes" },
		{ id: "task_notify", action: "notify", type: "once", schedule: "5m", message: "hi", quiet: true },
	], NOW);
	assert.equal(sanitized.find((t) => t.id === "task_q").quiet, true);
	assert.equal(sanitized.find((t) => t.id === "task_v").quiet, false);
	assert.equal(sanitized.find((t) => t.id === "task_d").quiet, undefined);
	assert.equal(sanitized.find((t) => t.id === "task_bad").quiet, undefined);
	assert.equal(sanitized.find((t) => t.id === "task_notify").quiet, undefined);

	assert.throws(
		() => core.updateScheduledTask(sanitized, "task_notify", { quiet: true }, NOW),
		/quiet is only supported for shell/,
	);
	core.updateScheduledTask(sanitized, "task_q", { quiet: false }, NOW);
	assert.equal(sanitized.find((t) => t.id === "task_q").quiet, false);
	core.updateScheduledTask(sanitized, "task_q", { action: "notify", message: "done" }, NOW);
	assert.equal(sanitized.find((t) => t.id === "task_q").quiet, undefined);
});

for (const policy of [
	{ name: "wakeOn: failure exiting 0", taskInput: { wakeOn: "failure", failurePrompt: "Investigate." }, runs: 1 },
	{ name: "wakeOn: never", taskInput: { wakeOn: "never" }, runs: 1 },
	{ name: "unchanged wakeOn: change", taskInput: { wakeOn: "change", followUpPrompt: "Review change." }, runs: 2 },
]) {
	test(`default quiet for ${policy.name} emits no start notify or completion message while preserving history and widget`, async () => {
		const timers = controlledTimers();
		const runtime = await harness(ROOT, async () => ({ code: 0, stdout: "steady\n", stderr: "", killed: false }), timers.sandbox);
		const { notifications, widgets } = attachUI(runtime);
		try {
			await runtime.start();
			const created = await runtime.call("schedule_task", {
				action: "shell",
				type: "interval",
				schedule: "0.02s",
				command: "echo steady",
				name: "Steady watch",
				maxRuns: policy.runs + 1,
				...policy.taskInput,
			});
			const id = created.details.task.id;
			for (let i = 0; i < policy.runs; i++) {
				await timers.runNext(runtime);
			}

			assert.equal(
				notifications.filter((n) => n.message.includes("Running scheduled command:")).length,
				0,
				"start notification must be suppressed",
			);
			assert.equal(runtime.messages.length, 0, "no scheduled-task message should enter transcript or context");
			assert.equal(runtime.wakes.length, 0);

			const listed = await runtime.call("list_scheduled_tasks", { id, includeHistory: true });
			const text = listed.content[0].text;
			assert.match(text, new RegExp(`runs=${policy.runs} last=success`));
			assert.match(text, /wake=suppressed/);

			const lastWidget = widgets.at(-1)?.content;
			assert.ok(Array.isArray(lastWidget) && lastWidget.some((line) => line.includes(`runs=${policy.runs}`) && line.includes("last=success")));
		} finally {
			await runtime.close();
		}
	});
}

test("waking runs still deliver wakes normally under default quiet and verbose policies", async () => {
	const timers = controlledTimers();
	let calls = 0;
	const runtime = await harness(ROOT, async (_cmd, args) => {
		const command = args.at(-1);
		if (command === "fail-cmd") return { code: 1, stdout: "", stderr: "boom\n", killed: false };
		if (command === "change-cmd") return { code: 0, stdout: calls++ === 0 ? "v1\n" : "v2\n", stderr: "", killed: false };
		return { code: 0, stdout: "ok\n", stderr: "", killed: false };
	}, timers.sandbox);
	const { notifications } = attachUI(runtime);
	try {
		await runtime.start();
		await runtime.call("schedule_task", {
			action: "shell", type: "interval", schedule: "0.02s", command: "fail-cmd",
			wakeOn: "failure", failurePrompt: "Fix failure.", maxRuns: 1,
		});
		await timers.runNext(runtime);
		assert.equal(notifications.filter((n) => n.message.includes("Running scheduled command: fail-cmd")).length, 0);
		assert.equal(runtime.wakes.length, 1);
		assert.match(runtime.wakes[0].text, /Fix failure\./);

		await runtime.call("schedule_task", {
			action: "shell", type: "interval", schedule: "0.02s", command: "change-cmd",
			wakeOn: "change", followUpPrompt: "Check diff.", maxRuns: 2,
		});
		await timers.runNext(runtime);
		assert.equal(runtime.wakes.length, 1);
		await timers.runNext(runtime);
		assert.equal(notifications.filter((n) => n.message.includes("Running scheduled command: change-cmd")).length, 0);
		assert.equal(runtime.wakes.length, 2);
		assert.match(runtime.wakes[1].text, /Check diff\./);

		await runtime.call("schedule_task", {
			action: "shell", type: "once", schedule: "0.02s", command: "always-cmd",
			wakeOn: "always", followUpPrompt: "Report always.",
		});
		await timers.runNext(runtime);
		assert.equal(notifications.filter((n) => n.message.includes("Running scheduled command: always-cmd")).length, 1);
		assert.equal(runtime.wakes.length, 3);
		assert.match(runtime.wakes[2].text, /Report always\./);
	} finally {
		await runtime.close();
	}
});

test("explicit quiet: true on wakeOn: always suppresses start notify while still delivering wake", async () => {
	const timers = controlledTimers();
	const runtime = await harness(ROOT, async () => ({ code: 0, stdout: "ok\n", stderr: "", killed: false }), timers.sandbox);
	const { notifications } = attachUI(runtime);
	try {
		await runtime.start();
		await runtime.call("schedule_task", {
			action: "shell", type: "once", schedule: "0.02s", command: "echo always",
			wakeOn: "always", quiet: true, followUpPrompt: "Summarize.",
		});
		await timers.runNext(runtime);

		assert.equal(notifications.filter((n) => n.message.includes("Running scheduled command:")).length, 0);
		assert.equal(runtime.wakes.length, 1);
		assert.equal(runtime.messages.length, 1);
		assert.equal(runtime.messages[0].options.triggerTurn, true);
	} finally {
		await runtime.close();
	}
});

test("explicit quiet: false on wakeOn: failure restores start notify and completion notice", async () => {
	const timers = controlledTimers();
	const runtime = await harness(ROOT, async () => ({ code: 0, stdout: "ok\n", stderr: "", killed: false }), timers.sandbox);
	const { notifications } = attachUI(runtime);
	try {
		await runtime.start();
		await runtime.call("schedule_task", {
			action: "shell", type: "once", schedule: "0.02s", command: "echo verbose",
			wakeOn: "failure", quiet: false, failurePrompt: "Investigate.",
		});
		await timers.runNext(runtime);

		assert.equal(notifications.filter((n) => n.message === "Running scheduled command: echo verbose").length, 1);
		assert.equal(runtime.wakes.length, 0);
		assert.equal(runtime.messages.length, 1);
		assert.equal(runtime.messages[0].options.triggerTurn, false);
		assert.match(runtime.messages[0].message.content, /finished with exit code 0: echo verbose/);
	} finally {
		await runtime.close();
	}
});

test("failed wake delivery on a quiet task still falls back to recording the completion notice", async () => {
	const timers = controlledTimers();
	const runtime = await harness(ROOT, async () => ({ code: 1, stdout: "", stderr: "fail\n", killed: false }), timers.sandbox);
	attachUI(runtime);
	try {
		await runtime.start();
		await runtime.call("schedule_task", {
			action: "shell", type: "once", schedule: "0.02s", command: "false",
			wakeOn: "failure", quiet: true, failurePrompt: "Investigate.",
		});
		runtime.wakes.push = () => { throw new Error("wake queue rejected"); };
		await timers.runNext(runtime);

		assert.equal(runtime.messages.length, 1);
		assert.equal(runtime.messages[0].options.triggerTurn, false);
		assert.match(runtime.messages[0].message.content, /finished with exit code 1: false/);
		assert.equal((await runtime.tasks())[0].history[0].wakeDisposition, "failed");
	} finally {
		await runtime.close();
	}
});

test("quiet must be a boolean or null, so a string like \"false\" is rejected instead of read as true", () => {
	const now = new Date("2026-12-19T12:00:00Z");
	for (const quiet of ["false", 0, 1, "yes"]) {
		assert.throws(() => core.createScheduledTask({ action: "shell", schedule: "5m", command: "check", quiet }, now), /quiet must be true, false or null/);
	}
	const tasks = [core.createScheduledTask({ action: "shell", type: "interval", schedule: "5m", command: "check" }, now, () => "task_b")];
	assert.throws(() => core.updateScheduledTask(tasks, "task_b", { quiet: "false" }, now), /quiet must be true, false or null/);
	assert.equal("quiet" in tasks[0], false);
});

test("quiet null removes the override so the wake-policy default applies again", async () => {
	const tasks = [core.createScheduledTask({ action: "shell", type: "interval", schedule: "5m", command: "check", wakeOn: "failure", quiet: false }, new Date("2026-12-19T12:00:00Z"), () => "task_n")];
	assert.equal(core.isShellTaskQuiet(tasks[0]), false);
	core.updateScheduledTask(tasks, "task_n", { quiet: null }, new Date("2026-12-19T12:00:00Z"));
	assert.equal("quiet" in tasks[0], false);
	assert.equal(core.isShellTaskQuiet(tasks[0]), true);
	core.updateScheduledTask(tasks, "task_n", { wakeOn: "always" }, new Date("2026-12-19T12:00:00Z"));
	assert.equal(core.isShellTaskQuiet(tasks[0]), false, "the default follows later wakeOn changes");

	const created = core.createScheduledTask({ action: "shell", type: "interval", schedule: "5m", command: "check", quiet: null }, new Date("2026-12-19T12:00:00Z"), () => "task_c");
	assert.equal("quiet" in created, false, "null on create means no override");
	assert.equal(core.isShellTaskQuiet(created), true);
	const notify = core.createScheduledTask({ action: "notify", schedule: "5m", message: "hi", quiet: null }, new Date("2026-12-19T12:00:00Z"), () => "task_m");
	core.updateScheduledTask([notify], "task_m", { quiet: null }, new Date("2026-12-19T12:00:00Z"));
	assert.equal("quiet" in notify, false);

	const runtime = await harness(ROOT, async () => ({ code: 0, stdout: "", stderr: "", killed: false }));
	try {
		await runtime.start();
		const created = await runtime.call("schedule_task", { action: "shell", type: "interval", schedule: "5m", command: "check", quiet: true });
		await runtime.call("manage_scheduled_task", { action: "update", id: created.details.task.id, quiet: null });
		assert.equal("quiet" in (await runtime.tasks())[0], false);
	} finally {
		await runtime.close();
	}
});

test("manage_scheduled_task update toggles quiet and persists across session reload", async () => {
	const timers = controlledTimers();
	const runtime = await harness(ROOT, async () => ({ code: 0, stdout: "ok\n", stderr: "", killed: false }), timers.sandbox);
	const { notifications } = attachUI(runtime);
	try {
		await runtime.start();
		const created = await runtime.call("schedule_task", {
			action: "shell", type: "interval", schedule: "0.02s", command: "echo toggle",
			wakeOn: "failure", failurePrompt: "Investigate.",
		});
		const id = created.details.task.id;

		// Run 1: default quiet -> silent.
		await timers.runNext(runtime);
		assert.equal(notifications.length, 0);
		assert.equal(runtime.messages.length, 0);

		// Toggle to verbose, reload session, confirm persistence and notices.
		await runtime.call("manage_scheduled_task", { action: "update", id, quiet: false });
		assert.equal((await runtime.tasks())[0].quiet, false);
		await runtime.events.session_shutdown({}, runtime.context);
		await runtime.start();
		assert.equal((await runtime.tasks())[0].quiet, false);

		// Run 2: verbose after reload -> emits start notify + completion notice.
		await timers.runNext(runtime);
		assert.equal(notifications.filter((n) => n.message === "Running scheduled command: echo toggle").length, 1);
		assert.equal(runtime.messages.length, 1);
		assert.match(runtime.messages[0].message.content, /finished with exit code 0: echo toggle/);

		// Toggle back to quiet, reload session, confirm silence again.
		await runtime.call("manage_scheduled_task", { action: "update", id, quiet: true });
		await runtime.events.session_shutdown({}, runtime.context);
		await runtime.start();
		assert.equal((await runtime.tasks())[0].quiet, true);

		// Run 3: quiet again -> no new notify or completion message.
		await timers.runNext(runtime);
		assert.equal(notifications.filter((n) => n.message === "Running scheduled command: echo toggle").length, 1);
		assert.equal(runtime.messages.length, 1);
		assert.equal((await runtime.tasks())[0].runCount, 3);
	} finally {
		await runtime.close();
	}
});
