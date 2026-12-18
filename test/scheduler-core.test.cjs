const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { mkdirSync, mkdtempSync, rmSync, symlinkSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { dirname, join, resolve } = require("node:path");

const {
	parseWhen,
	parseDurationMs,
	validateTaskSchedule,
	splitScheduleCommand,
	createScheduledTask,
	cancelScheduledTask,
	enableScheduledTask,
	disableScheduledTask,
	removeScheduledTask,
	updateScheduledTask,
	markScheduledTaskRunning,
	markScheduledTaskCompleted,
	markScheduledTaskFailed,
	formatTaskList,
	pendingTasks,
	dueTasks,
	sanitizeTasks,
	parseCatchUpOptions,
	parseWidgetPreference,
	selectCatchUpCronTasks,
	recoverInterruptedTasks,
	taskMatchesScope,
	shouldWakeForShellResult,
	normalizeStopOn,
	VALID_STOP_ON,
	formatAbsoluteTime,
	expireOverdueTasks,
	canClaimTask,
} = require("../extensions/scheduler/scheduler-core.cjs");

const NOW = new Date(2026, 6, 5, 12, 0, 0, 0);

function minutes(value) {
	return value * 60 * 1000;
}

function localAt(daysFromNow, hour, minute = 0) {
	const d = new Date(NOW.getTime());
	d.setDate(d.getDate() + daysFromNow);
	d.setHours(hour, minute, 0, 0);
	return d.getTime();
}

test("parseWhen handles relative durations", () => {
	assert.equal(parseWhen("5m", NOW).dueAtMs, NOW.getTime() + minutes(5));
	assert.equal(parseWhen("+5m", NOW).dueAtMs, NOW.getTime() + minutes(5));
	assert.equal(parseWhen("in 5 minutes", NOW).dueAtMs, NOW.getTime() + minutes(5));
	assert.equal(parseWhen("1h30m", NOW).dueAtMs, NOW.getTime() + minutes(90));
	assert.equal(parseWhen("2 days", NOW).dueAtMs, NOW.getTime() + minutes(2 * 24 * 60));
});

test("parseWhen handles clock times", () => {
	assert.equal(parseWhen("14:30", NOW).dueAtMs, localAt(0, 14, 30));
	assert.equal(parseWhen("9am", NOW).dueAtMs, localAt(1, 9, 0));
	assert.equal(parseWhen("tomorrow at 9am", NOW).dueAtMs, localAt(1, 9, 0));
});

test("parseWhen rejects invalid or past inputs", () => {
	assert.throws(() => parseWhen("nonsense", NOW), /Could not parse/);
	assert.throws(() => parseWhen("2020-01-01T00:00:00Z", NOW), /past/);
});

test("validateTaskSchedule supports once, interval, and cron", () => {
	const once = validateTaskSchedule("once", "5m", NOW);
	assert.equal(once.type, "once");
	assert.equal(Date.parse(once.nextRun), NOW.getTime() + minutes(5));

	const interval = validateTaskSchedule("interval", "10m", NOW);
	assert.equal(interval.type, "interval");
	assert.equal(interval.intervalMs, minutes(10));
	assert.equal(Date.parse(interval.nextRun), NOW.getTime() + minutes(10));

	const cron = validateTaskSchedule("cron", "0 */5 * * * *", NOW);
	assert.equal(cron.type, "cron");
	assert.ok(Date.parse(cron.nextRun) > NOW.getTime());
	assert.throws(() => validateTaskSchedule("cron", "not cron", NOW), /Invalid cron/);
	assert.throws(() => validateTaskSchedule("interval", "tomorrow", NOW), /Invalid interval/);
});

test("validateTaskSchedule rejects malformed tokens instead of interpreting a different cron", () => {
	for (const schedule of ["0 3* * * * *", "0 0 9 * * SUN6"]) {
		assert.throws(() => validateTaskSchedule("cron", schedule, NOW), /Invalid cron/);
	}
});

test("scheduler core resolves croner when loaded through a preserved symlink", () => {
	const tmp = mkdtempSync(join(tmpdir(), "pi-scheduler-preserve-symlink-"));
	try {
		const linkedCore = join(tmp, "node_modules", "@jl1990", "pi-scheduler", "extensions", "scheduler", "scheduler-core.cjs");
		mkdirSync(dirname(linkedCore), { recursive: true });
		symlinkSync(resolve(__dirname, "..", "extensions", "scheduler", "scheduler-core.cjs"), linkedCore);

		const script = [
			`const core = require(${JSON.stringify(linkedCore)});`,
			`const result = core.validateTaskSchedule("cron", "0 */5 * * * *", new Date("2026-07-05T12:00:00Z"));`,
			`console.log(result.type);`,
		].join("\n");
		const result = spawnSync(process.execPath, ["--preserve-symlinks", "-e", script], {
			encoding: "utf8",
		});

		assert.equal(result.status, 0, result.stderr || result.stdout);
		assert.match(result.stdout, /cron/);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("splitScheduleCommand separates optional action, type, schedule, and payload", () => {
	assert.deepEqual(splitScheduleCommand("in 5 minutes stretch", NOW), {
		action: "notify",
		type: "once",
		schedule: "in 5 minutes",
		whenText: "in 5 minutes",
		payload: "stretch",
	});
	assert.deepEqual(splitScheduleCommand("prompt 5m summarize this session", NOW), {
		action: "prompt",
		type: "once",
		schedule: "5m",
		whenText: "5m",
		payload: "summarize this session",
	});
	assert.deepEqual(splitScheduleCommand("shell at 14:30 npm test", NOW), {
		action: "shell",
		type: "once",
		schedule: "at 14:30",
		whenText: "at 14:30",
		payload: "npm test",
	});
	assert.deepEqual(splitScheduleCommand("prompt tomorrow at 9am check build", NOW), {
		action: "prompt",
		type: "once",
		schedule: "tomorrow at 9am",
		whenText: "tomorrow at 9am",
		payload: "check build",
	});
});

test("splitScheduleCommand supports :: separators and recurring syntax", () => {
	assert.deepEqual(splitScheduleCommand("shell in 10m :: echo 'hello world' && date", NOW), {
		action: "shell",
		type: "once",
		schedule: "in 10m",
		whenText: "in 10m",
		payload: "echo 'hello world' && date",
	});
	assert.deepEqual(splitScheduleCommand("2026-07-06T10:00:00 :: absolute default notify", NOW), {
		action: "notify",
		type: "once",
		schedule: "2026-07-06T10:00:00",
		whenText: "2026-07-06T10:00:00",
		payload: "absolute default notify",
	});
	assert.deepEqual(splitScheduleCommand("shell every 5m :: date", NOW), {
		action: "shell",
		type: "interval",
		schedule: "5m",
		whenText: "5m",
		payload: "date",
	});
	assert.deepEqual(splitScheduleCommand("prompt interval 10m :: check pipeline", NOW), {
		action: "prompt",
		type: "interval",
		schedule: "10m",
		whenText: "10m",
		payload: "check pipeline",
	});
	assert.deepEqual(splitScheduleCommand("prompt cron 0 */5 * * * * :: check pipeline", NOW), {
		action: "prompt",
		type: "cron",
		schedule: "0 */5 * * * *",
		whenText: "0 */5 * * * *",
		payload: "check pipeline",
	});
});

test("createScheduledTask validates action payloads and task metadata", () => {
	const notify = createScheduledTask(
		{
			action: "notify",
			whenText: "5m",
			message: "Take a break",
			cwd: "/tmp/project",
			name: "break",
			description: "Human reminder",
			scope: "cwd",
			maxRuns: 3,
		},
		NOW,
		() => "task_notify",
	);
	assert.equal(notify.id, "task_notify");
	assert.equal(notify.status, "pending");
	assert.equal(notify.enabled, true);
	assert.equal(notify.type, "once");
	assert.equal(notify.schedule, "5m");
	assert.equal(notify.action, "notify");
	assert.equal(notify.message, "Take a break");
	assert.equal(notify.name, "break");
	assert.equal(notify.description, "Human reminder");
	assert.equal(notify.scope, "cwd");
	assert.equal(notify.maxRuns, 3);
	assert.equal(notify.runCount, 0);
	assert.equal(Date.parse(notify.dueAt), NOW.getTime() + minutes(5));
	assert.equal(notify.nextRun, notify.dueAt);
	assert.equal(notify.cwd, "/tmp/project");

	const prompt = createScheduledTask(
		{ action: "prompt", whenText: "10m", prompt: "Summarize progress" },
		NOW,
		() => "task_prompt",
	);
	assert.equal(prompt.prompt, "Summarize progress");

	const shell = createScheduledTask(
		{
			action: "shell",
			type: "interval",
			schedule: "15m",
			command: "npm test",
			timeoutMs: 1000,
			followUpPrompt: "Review the test result and decide next steps.",
			successPrompt: "Celebrate success.",
			failurePrompt: "Debug the failure.",
			wakeOn: "failure",
		},
		NOW,
		() => "task_shell",
	);
	assert.equal(shell.command, "npm test");
	assert.equal(shell.type, "interval");
	assert.equal(shell.intervalMs, minutes(15));
	assert.equal(shell.timeoutMs, 1000);
	assert.equal(shell.followUpPrompt, "Review the test result and decide next steps.");
	assert.equal(shell.successPrompt, "Celebrate success.");
	assert.equal(shell.failurePrompt, "Debug the failure.");
	assert.equal(shell.wakeOn, "failure");

	assert.throws(() => createScheduledTask({ action: "prompt", whenText: "5m" }, NOW), /prompt is required/);
	assert.throws(() => createScheduledTask({ action: "shell", whenText: "5m" }, NOW), /command is required/);
	assert.throws(() => createScheduledTask({ action: "notify", whenText: "5m", message: "x", maxRuns: 0 }, NOW), /maxRuns/);
});

test("task expiry is persisted as an absolute deadline and rejects non-positive durations", () => {
	const now = new Date("2026-07-05T12:00:00.000Z");
	const task = createScheduledTask({ action: "notify", whenText: "5m", message: "A", expiresIn: "1h" }, now, () => "expiry");
	assert.equal(task.expiresAt, "2026-07-05T13:00:00.000Z");
	assert.throws(() => createScheduledTask({ action: "notify", whenText: "5m", message: "A", expiresIn: "0m" }, now), /expiresIn/);
	assert.throws(() => createScheduledTask({ action: "notify", whenText: "5m", message: "A", expiresIn: "nope" }, now), /expiresIn/);
});

test("expired pending tasks become distinguishable disabled tasks and cannot be enabled without renewal", () => {
	const created = createScheduledTask({ action: "notify", whenText: "5m", message: "A", expiresIn: "10m" }, NOW, () => "expiry");
	const tasks = [created];
	const expired = expireOverdueTasks(tasks, new Date(NOW.getTime() + 11 * 60_000));
	assert.equal(expired.length, 1);
	assert.equal(created.status, "expired");
	assert.equal(created.enabled, false);
	assert.throws(() => enableScheduledTask(tasks, "expiry", new Date(NOW.getTime() + 11 * 60_000)), /renew|expired/i);
	updateScheduledTask(tasks, "expiry", { expiresIn: "1h", enabled: true }, new Date(NOW.getTime() + 11 * 60_000));
	assert.equal(created.status, "pending");
	assert.equal(created.enabled, true);
	assert.equal(created.expiresAt, new Date(NOW.getTime() + 71 * 60_000).toISOString());
});

test("claim deadline helper rejects a task at or after expiry", () => {
	const task = createScheduledTask({ action: "notify", whenText: "5m", message: "A", expiresIn: "10m" }, NOW, () => "expiry");
	assert.equal(canClaimTask(task, new Date(NOW.getTime() + 9 * 60_000)), true);
	assert.equal(canClaimTask(task, new Date(NOW.getTime() + 10 * 60_000)), false);
});

test("expiry is strict at the boundary and never blocks a run before its due time", () => {
	const now = new Date("2026-07-05T12:00:00.000Z");
	const task = createScheduledTask({ action: "notify", whenText: "1h", message: "A", expiresIn: "2h" }, now, () => "boundary");
	assert.equal(canClaimTask(task, new Date("2026-07-05T13:59:59.999Z")), true);
	assert.equal(canClaimTask(task, new Date("2026-07-05T14:00:00.000Z")), false);
	assert.equal(dueTasks([task], new Date("2026-07-05T12:59:59.999Z")).length, 0);
	assert.equal(expireOverdueTasks([task], new Date("2026-07-05T12:59:59.999Z")).length, 0);
});

test("disabled tasks expire by deadline, while cancellation remains cancellation", () => {
	const now = new Date("2026-07-05T12:00:00.000Z");
	const disabled = createScheduledTask({ action: "notify", whenText: "1h", message: "A", expiresIn: "10m", enabled: false }, now, () => "disabled-expiry");
	const cancelled = createScheduledTask({ action: "notify", whenText: "1h", message: "B", expiresIn: "10m" }, now, () => "cancelled-expiry");
	const tasks = [disabled, cancelled];
	cancelScheduledTask(tasks, "cancelled-expiry", now);
	expireOverdueTasks(tasks, new Date("2026-07-05T12:11:00.000Z"));
	assert.equal(disabled.status, "expired");
	assert.equal(cancelled.status, "cancelled");
	assert.throws(() => enableScheduledTask(tasks, "disabled-expiry", new Date("2026-07-05T12:11:00.000Z")), /renew|expired/i);
});

test("expiry can be renewed or cleared, and an in-flight run is allowed to finish", () => {
	const now = new Date("2026-07-05T12:00:00.000Z");
	const task = createScheduledTask({ action: "prompt", type: "interval", schedule: "5m", prompt: "A", expiresIn: "10m" }, now, () => "running-expiry");
	const tasks = [task];
	markScheduledTaskRunning(tasks, task.id, new Date("2026-07-05T12:05:00.000Z"));
	assert.equal(expireOverdueTasks(tasks, new Date("2026-07-05T12:11:00.000Z")).length, 0);
	assert.equal(task.status, "running");
	updateScheduledTask(tasks, task.id, { expiresIn: "1h" }, new Date("2026-07-05T12:11:00.000Z"));
	assert.equal(task.status, "running");
	markScheduledTaskCompleted(tasks, task.id, new Date("2026-07-05T12:12:00.000Z"), { ok: true });
	assert.equal(task.status, "pending");
	updateScheduledTask(tasks, task.id, { expiresIn: null }, new Date("2026-07-05T12:13:00.000Z"));
	assert.equal(task.expiresAt, undefined);
});

test("sanitizeTasks migrates current one-shot task records", () => {
	const legacy = {
		id: "legacy",
		action: "notify",
		status: "pending",
		createdAt: NOW.toISOString(),
		dueAt: new Date(NOW.getTime() + minutes(5)).toISOString(),
		whenText: "5m",
		message: "legacy reminder",
	};

	const [task] = sanitizeTasks([legacy]);
	assert.equal(task.id, "legacy");
	assert.equal(task.type, "once");
	assert.equal(task.enabled, true);
	assert.equal(task.runCount, 0);
	assert.equal(task.schedule, "5m");
	assert.equal(task.nextRun, legacy.dueAt);
	assert.equal(task.scope, "global");
});

test("task lifecycle helpers update enabled state and recurrence metadata", () => {
	const tasks = [
		createScheduledTask({ action: "notify", whenText: "5m", message: "A" }, NOW, () => "a"),
		createScheduledTask({ action: "prompt", type: "interval", schedule: "10m", prompt: "B", maxRuns: 1 }, NOW, () => "b"),
	];

	assert.deepEqual(pendingTasks(tasks).map((t) => t.id), ["a", "b"]);
	assert.deepEqual(dueTasks(tasks, new Date(NOW.getTime() + minutes(6))).map((t) => t.id), ["a"]);

	const disabled = disableScheduledTask(tasks, "b", NOW);
	assert.equal(disabled.enabled, false);
	assert.deepEqual(pendingTasks(tasks).map((t) => t.id), ["a"]);

	const enabled = enableScheduledTask(tasks, "b", NOW);
	assert.equal(enabled.enabled, true);
	assert.equal(enabled.status, "pending");

	const updated = updateScheduledTask(tasks, "b", { schedule: "15m", name: "poll" }, NOW);
	assert.equal(updated.name, "poll");
	assert.equal(updated.intervalMs, minutes(15));
	updateScheduledTask(tasks, "b", { scope: "session", sessionFile: "/sessions/current.jsonl" }, NOW);
	assert.equal(updated.scope, "session");
	assert.equal(updated.sessionFile, "/sessions/current.jsonl");
	updateScheduledTask(tasks, "b", { scope: "cwd", sessionFile: null, cwd: "/work/project" }, NOW);
	assert.equal(updated.scope, "cwd");
	assert.equal(updated.cwd, "/work/project");
	assert.equal("sessionFile" in updated, false);

	const running = markScheduledTaskRunning(tasks, "b", NOW);
	assert.equal(running.status, "running");
	assert.equal(running.lastStatus, "running");

	const completed = markScheduledTaskCompleted(tasks, "b", NOW, { ok: true }, { ok: true });
	assert.equal(completed.runCount, 1);
	assert.equal(completed.lastStatus, "success");
	assert.equal(completed.enabled, false);
	assert.equal(completed.status, "fired");
	assert.deepEqual(completed.result, { ok: true });

	const cancelled = cancelScheduledTask(tasks, "a", NOW);
	assert.equal(cancelled.id, "a");
	assert.equal(cancelled.status, "cancelled");
	assert.equal(cancelled.enabled, false);
	assert.equal(typeof cancelled.cancelledAt, "string");

	assert.throws(() => cancelScheduledTask(tasks, "missing", NOW), /not found/);
	assert.equal(removeScheduledTask(tasks, "a").id, "a");
	assert.equal(tasks.some((task) => task.id === "a"), false);
});

test("stopOn is shell-only, defaults to never, and stops recurring runs on matching results", () => {
	assert.deepEqual([...VALID_STOP_ON], ["success", "failure", "never"]);
	assert.equal(normalizeStopOn(undefined), "never");
	assert.equal(normalizeStopOn(" SUCCESS "), "success");
	assert.throws(() => normalizeStopOn("always"), /Invalid stopOn/);

	const defaultTask = createScheduledTask({ action: "shell", type: "interval", schedule: "5m", command: "true" }, NOW, () => "default");
	assert.equal(defaultTask.stopOn, "never");
	assert.throws(() => createScheduledTask({ action: "notify", type: "interval", schedule: "5m", message: "x", stopOn: "success" }, NOW), /stopOn.*shell/i);

	const successTasks = [createScheduledTask({ action: "shell", type: "interval", schedule: "5m", command: "true", stopOn: "success" }, NOW, () => "success")];
	markScheduledTaskRunning(successTasks, "success", NOW);
	const success = markScheduledTaskCompleted(successTasks, "success", NOW, { ok: true }, { ok: true });
	assert.equal(success.status, "fired");
	assert.equal(success.enabled, false);
	assert.match(success.stopReason, /stopOn=success/);

	const failureTasks = [createScheduledTask({ action: "shell", type: "interval", schedule: "5m", command: "true", stopOn: "failure" }, NOW, () => "failure")];
	markScheduledTaskRunning(failureTasks, "failure", NOW);
	const failure = markScheduledTaskCompleted(failureTasks, "failure", NOW, { code: 0, killed: true });
	assert.equal(failure.status, "failed");
	assert.equal(failure.enabled, false);
	assert.match(failure.stopReason, /stopOn=failure/);
});

test("stopOn survives sanitization and can be updated on shell tasks", () => {
	const task = createScheduledTask({ action: "shell", type: "interval", schedule: "5m", command: "true" }, NOW, () => "update");
	assert.equal(updateScheduledTask([task], "update", { stopOn: "failure" }, NOW).stopOn, "failure");
	assert.throws(() => updateScheduledTask([task], "update", { stopOn: "success", action: "notify" }, NOW), /stopOn.*shell/i);
	const [migrated] = sanitizeTasks([{ ...task, stopOn: "success" }], NOW);
	assert.equal(migrated.stopOn, "success");
	const [legacyNonShell] = sanitizeTasks([{ ...task, action: "notify", message: "x", command: undefined, stopOn: "success" }], NOW);
	assert.equal(legacyNonShell.stopOn, undefined);
});

test("a recurring task disabled while running is not stopped by its result", () => {
	const tasks = [createScheduledTask({ action: "shell", type: "interval", schedule: "5m", command: "true", stopOn: "success" }, NOW, () => "inflight")];
	markScheduledTaskRunning(tasks, "inflight", NOW);
	disableScheduledTask(tasks, "inflight", NOW);
	const completed = markScheduledTaskCompleted(tasks, "inflight", NOW, { ok: true }, { ok: true });
	assert.equal(completed.status, "pending");
	assert.equal(completed.enabled, false);
	assert.equal(completed.nextRun, undefined);
});

test("failed recurring runs stay scheduled unless maxRuns is reached", () => {
	const tasks = [
		createScheduledTask({ action: "shell", type: "interval", schedule: "5m", command: "false" }, NOW, () => "shell"),
	];
	markScheduledTaskRunning(tasks, "shell", NOW);
	const failed = markScheduledTaskFailed(tasks, "shell", NOW, new Error("boom"));
	assert.equal(failed.enabled, true);
	assert.equal(failed.status, "pending");
	assert.equal(failed.lastStatus, "error");
	assert.equal(failed.lastError, "boom");
	assert.equal(failed.runCount, 1);
});

test("catch-up options validate environment overrides", () => {
	assert.deepEqual(parseCatchUpOptions({}), { windowHours: 24, maxFire: 5 });
	assert.deepEqual(
		parseCatchUpOptions({ PI_SCHEDULER_CATCHUP_WINDOW_H: "6", PI_SCHEDULER_CATCHUP_MAX: "12" }),
		{ windowHours: 6, maxFire: 12 },
	);
	assert.deepEqual(
		parseCatchUpOptions({ PI_SCHEDULER_CATCHUP_WINDOW_H: "-1", PI_SCHEDULER_CATCHUP_MAX: "-1" }),
		{ windowHours: 24, maxFire: 5 },
	);
	assert.deepEqual(
		parseCatchUpOptions({ PI_SCHEDULER_CATCHUP_WINDOW_H: "Infinity", PI_SCHEDULER_CATCHUP_MAX: "2.5" }),
		{ windowHours: 24, maxFire: 5 },
	);
	assert.deepEqual(
		parseCatchUpOptions({ PI_SCHEDULER_CATCHUP_WINDOW_H: "invalid", PI_SCHEDULER_CATCHUP_MAX: "invalid" }),
		{ windowHours: 24, maxFire: 5 },
	);
	assert.deepEqual(
		parseCatchUpOptions({ PI_SCHEDULER_CATCHUP_WINDOW_H: "0", PI_SCHEDULER_CATCHUP_MAX: "0" }),
		{ windowHours: 0, maxFire: 0 },
	);
	assert.deepEqual(
		parseCatchUpOptions({ PI_SCHEDULER_CATCHUP_WINDOW_H: "  ", PI_SCHEDULER_CATCHUP_MAX: "  " }),
		{ windowHours: 24, maxFire: 5 },
	);
});

test("widget preference environment variable accepts collapsed, expanded, and off case-insensitively", () => {
	assert.equal(parseWidgetPreference(), undefined);
	assert.equal(parseWidgetPreference({}), undefined);
	assert.equal(parseWidgetPreference({ PI_SCHEDULER_WIDGET: "" }), undefined);
	assert.equal(parseWidgetPreference({ PI_SCHEDULER_WIDGET: "  " }), undefined);
	assert.equal(parseWidgetPreference({ PI_SCHEDULER_WIDGET: "invalid" }), undefined);
	assert.equal(parseWidgetPreference({ PI_SCHEDULER_WIDGET: 123 }), undefined);
	assert.deepEqual(parseWidgetPreference({ PI_SCHEDULER_WIDGET: "collapsed" }), { enabled: true, collapsed: true });
	assert.deepEqual(parseWidgetPreference({ PI_SCHEDULER_WIDGET: "  COLLAPSED " }), { enabled: true, collapsed: true });
	assert.deepEqual(parseWidgetPreference({ PI_SCHEDULER_WIDGET: "Expanded" }), { enabled: true, collapsed: false });
	assert.deepEqual(parseWidgetPreference({ PI_SCHEDULER_WIDGET: "OFF" }), { enabled: false, collapsed: false });
});

test("catch-up selects only due pending cron tasks and uses the latest missed occurrence", () => {
	const now = new Date("2026-07-05T12:00:30.000Z");
	const task = (id, schedule, nextRun, overrides = {}) => ({
		id,
		action: "notify",
		type: "cron",
		schedule,
		status: "pending",
		enabled: true,
		nextRun,
		dueAt: nextRun,
		message: id,
		...overrides,
	});
	const tasks = [
		task("latest", "0 * * * * *", "2026-07-05T11:40:00.000Z"),
		task("previous-minute", "0 59 * * * *", "2026-07-05T10:59:00.000Z"),
		task("future", "0 * * * * *", "2026-07-05T12:01:00.000Z"),
		task("running", "0 * * * * *", "2026-07-05T11:59:00.000Z", { status: "running" }),
		task("disabled", "0 * * * * *", "2026-07-05T11:59:00.000Z", { enabled: false }),
		task("once", "5m", "2026-07-05T11:59:00.000Z", { type: "once" }),
		task("invalid", "not cron", "2026-07-05T11:59:00.000Z"),
	];

	const selected = selectCatchUpCronTasks(tasks, now, { windowHours: 5 / 60, maxFire: 10 });
	assert.deepEqual(selected.map(({ task: selectedTask }) => selectedTask.id), ["latest", "previous-minute"]);
	assert.equal(selected[0].missedAt.toISOString(), "2026-07-05T12:00:00.000Z");
	assert.equal(selected[1].missedAt.toISOString(), "2026-07-05T11:59:00.000Z");
	assert.deepEqual(
		selectCatchUpCronTasks(tasks, now, { windowHours: 24, maxFire: 1 }).map(({ task: selectedTask }) => selectedTask.id),
		["latest"],
	);
	assert.deepEqual(selectCatchUpCronTasks(tasks, now, { windowHours: 24, maxFire: 0 }), []);
});

test("task scope matching fails closed for missing session and cwd identity", () => {
	const context = { cwd: "/work/project", sessionFile: "/sessions/current.jsonl" };
	assert.equal(taskMatchesScope({ scope: "global" }, context), true);
	assert.equal(taskMatchesScope({ scope: "cwd", cwd: "/work/project" }, context), true);
	assert.equal(taskMatchesScope({ scope: "cwd", cwd: "/work/other" }, context), false);
	assert.equal(taskMatchesScope({ scope: "cwd" }, context), false);
	assert.equal(taskMatchesScope({ scope: "session", sessionFile: "/sessions/current.jsonl" }, context), true);
	assert.equal(taskMatchesScope({ scope: "session", sessionFile: "/sessions/other.jsonl" }, context), false);
	assert.equal(taskMatchesScope({ scope: "session" }, context), false);
	assert.equal(taskMatchesScope({ scope: "session", sessionFile: "/sessions/current.jsonl" }, { cwd: "/work/project" }), false);
});

test("recoverInterruptedTasks fails one-shot attempts and reschedules recurring attempts", () => {
	const tasks = [
		createScheduledTask({ action: "shell", type: "once", schedule: "5m", command: "echo once" }, NOW, () => "once"),
		createScheduledTask({ action: "shell", type: "interval", schedule: "10m", command: "echo recurring" }, NOW, () => "interval"),
		createScheduledTask({ action: "notify", type: "once", schedule: "5m", message: "pending" }, NOW, () => "pending"),
		createScheduledTask({ action: "shell", type: "interval", schedule: "10m", command: "echo active" }, NOW, () => "active"),
	];
	markScheduledTaskRunning(tasks, "once", NOW);
	markScheduledTaskRunning(tasks, "interval", NOW, { runOwner: { pid: 101, attemptId: "dead-attempt" } });
	markScheduledTaskRunning(tasks, "active", NOW, { runOwner: { pid: 202, attemptId: "live-attempt" } });

	const recovered = recoverInterruptedTasks(tasks, new Date(NOW.getTime() + minutes(2)), {
		isOwnerActive: (owner) => owner?.pid === 202,
	});
	assert.deepEqual(recovered.map((task) => task.id), ["once", "interval"]);
	assert.equal(tasks[0].status, "failed");
	assert.equal(tasks[0].enabled, false);
	assert.equal(tasks[0].lastStatus, "error");
	assert.match(tasks[0].lastError, /interrupted/i);
	assert.equal(tasks[0].runCount, 1);
	assert.equal(tasks[1].status, "pending");
	assert.equal(tasks[1].enabled, true);
	assert.equal(tasks[1].lastStatus, "error");
	assert.match(tasks[1].lastError, /interrupted/i);
	assert.equal(tasks[1].runCount, 1);
	assert.ok(Date.parse(tasks[1].nextRun) > NOW.getTime() + minutes(2));
	assert.equal("runOwner" in tasks[1], false);
	assert.equal(tasks[2].status, "pending");
	assert.equal(tasks[2].runCount, 0);
	assert.equal(tasks[3].status, "running");
	assert.equal(tasks[3].runCount, 0);
	assert.equal(tasks[3].runOwner.attemptId, "live-attempt");
});

test("shell wakeOn helper matches success and failure conditions", () => {
	assert.equal(shouldWakeForShellResult({ wakeOn: "never", followUpPrompt: "x" }, { ok: false }), false);
	assert.equal(shouldWakeForShellResult({ wakeOn: "success", followUpPrompt: "x" }, { ok: true }), true);
	assert.equal(shouldWakeForShellResult({ wakeOn: "success", followUpPrompt: "x" }, { ok: false }), false);
	assert.equal(shouldWakeForShellResult({ wakeOn: "failure", followUpPrompt: "x" }, { ok: false }), true);
	assert.equal(shouldWakeForShellResult({ followUpPrompt: "x" }, { ok: true }), true);
	assert.equal(shouldWakeForShellResult({}, { ok: false }), false);
});

test("formatTaskList is readable and sorted by next run", () => {
	const tasks = [
		createScheduledTask({ action: "prompt", type: "interval", schedule: "10m", prompt: "B", name: "poll" }, NOW, () => "b"),
		createScheduledTask({ action: "notify", whenText: "5m", message: "A", name: "break" }, NOW, () => "a"),
	];
	const output = formatTaskList(tasks, NOW);
	assert.match(output, /a/);
	assert.match(output, /break/);
	assert.match(output, /A/);
	assert.match(output, /b/);
	assert.match(output, /poll/);
	assert.match(output, /interval/);
	assert.match(output, /runs=0/);
	assert.ok(output.indexOf("break") < output.indexOf("poll"));
});

test("formatAbsoluteTime shows same-day 24h time with at prefix", () => {
	const todayAfternoon = new Date(NOW.getTime() + 3 * 60 * 60 * 1000); // +3h = same day
	const result = formatAbsoluteTime(todayAfternoon.toISOString(), NOW);
	assert.match(result, /^at \d{2}:\d{2}$/);
	assert.doesNotMatch(result, /AM|PM/i);
});

test("formatAbsoluteTime shows tomorrow prefix for next day", () => {
	const nextDay = new Date(NOW.getTime() + 24 * 60 * 60 * 1000); // +1 day
	const result = formatAbsoluteTime(nextDay.toISOString(), NOW);
	assert.match(result, /^tomorrow at /);
});

test("formatAbsoluteTime shows on date prefix for beyond tomorrow", () => {
	const later = new Date(NOW.getTime() + 5 * 24 * 60 * 60 * 1000); // +5 days
	const result = formatAbsoluteTime(later.toISOString(), NOW);
	assert.match(result, /^on [A-Z][a-z]{2} \d+ at /);
});

test("formatAbsoluteTime returns unknown for invalid date", () => {
	assert.equal(formatAbsoluteTime("garbage", NOW), "unknown");
});
