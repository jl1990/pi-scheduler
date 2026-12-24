"use strict";

process.env.TZ = "America/New_York";

const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../extensions/scheduler/scheduler-core.cjs");

const {
	HOUR,
	formatAbsoluteTime,
	formatRelativeTime,
	formatTaskLine,
	formatTaskList,
	selectShellFollowUpPrompt,
	shellResultFingerprint,
	shouldWakeForInterruptedShell,
	shouldWakeForShellResult,
} = core;

const { NOW, make } = require("./helpers/core-fixtures.cjs");

// ---------------------------------------------------------------------------
// Shell wake decisions
// ---------------------------------------------------------------------------

test("a shell task with neither prompts nor wakeOn never wakes the session", () => {
	assert.equal(shouldWakeForShellResult({ action: "shell" }, { code: 1 }), false);
	assert.equal(selectShellFollowUpPrompt({ action: "shell" }, { code: 1 }), undefined);
	assert.equal(selectShellFollowUpPrompt({ wakeOn: "never" }, { code: 1 }), undefined);
});

test("wakeOn always/success/failure/never map to the command outcome", () => {
	const t = (wakeOn) => ({ wakeOn, command: "c" });
	assert.equal(shouldWakeForShellResult(t("always"), { code: 0 }), true);
	assert.equal(shouldWakeForShellResult(t("never"), { code: 1 }), false);
	assert.equal(shouldWakeForShellResult(t("success"), { code: 0 }), true);
	assert.equal(shouldWakeForShellResult(t("success"), { code: 2 }), false);
	assert.equal(shouldWakeForShellResult(t("failure"), { code: 2 }), true);
	assert.equal(shouldWakeForShellResult(t("failure"), { code: 0 }), false);
});

test("wakeOn change needs a matching baseline and a different fingerprint; a changed command or cwd is not a change", () => {
	const base = { wakeOn: "change", command: "ls", cwd: "/w" };
	const first = shellResultFingerprint({ stdout: "a", code: 0 });
	const second = shellResultFingerprint({ stdout: "b", code: 0 });
	assert.notEqual(first, second);
	const key = "ls\0/w";
	assert.equal(shouldWakeForShellResult({ ...base }, { stdout: "a", code: 0 }), false, "no baseline yet");
	assert.equal(shouldWakeForShellResult({ ...base, wakeOnChangeKey: key, lastResultFingerprint: first }, { stdout: "a", code: 0 }), false);
	assert.equal(shouldWakeForShellResult({ ...base, wakeOnChangeKey: key, lastResultFingerprint: first }, { stdout: "b", code: 0 }), true);
	assert.equal(shouldWakeForShellResult({ ...base, wakeOnChangeKey: "other\0/w", lastResultFingerprint: first }, { stdout: "b", code: 0 }), false);
	assert.equal(shouldWakeForShellResult({ wakeOn: "change", command: "ls", wakeOnChangeKey: "ls\0/r", lastResultFingerprint: first }, { stdout: "b", code: 0, cwd: "/r" }), true, "cwd falls back to the result's cwd");
	assert.equal(shouldWakeForShellResult({ wakeOn: "change", wakeOnChangeKey: "\0", lastResultFingerprint: first }, { stdout: "b", code: 0 }), true, "missing command and cwd use empty key parts");
});

test("a precomputed change fingerprint is used verbatim and fingerprints separate stdout from stderr and status", () => {
	assert.equal(shellResultFingerprint({ wakeOnChangeFingerprint: "custom" }), "custom");
	assert.notEqual(shellResultFingerprint({ stdout: "ab", stderr: "" }), shellResultFingerprint({ stdout: "a", stderr: "b" }));
	assert.notEqual(shellResultFingerprint({ code: 0 }), shellResultFingerprint({ code: 0, killed: true }));
	assert.notEqual(shellResultFingerprint({}), shellResultFingerprint({ code: 0 }));
	assert.match(shellResultFingerprint(undefined), /^[a-f0-9]{64}$/);
});

test("an interrupted shell run never counts as a change but wakes for failure-style policies", () => {
	assert.equal(shouldWakeForInterruptedShell({ wakeOn: "change", command: "c" }), false);
	assert.equal(shouldWakeForInterruptedShell({ wakeOn: "failure" }), true);
	assert.equal(shouldWakeForInterruptedShell({ wakeOn: "success" }), false);
	assert.equal(shouldWakeForInterruptedShell({ wakeOn: "always" }), true);
	assert.equal(shouldWakeForInterruptedShell({}), false);
});

test("follow-up prompt selection prefers the outcome-specific prompt, then the generic one, then a default for waking tasks", () => {
	const task = { successPrompt: "S", failurePrompt: "F", followUpPrompt: "G" };
	assert.equal(selectShellFollowUpPrompt(task, { code: 0 }), "S");
	assert.equal(selectShellFollowUpPrompt(task, { code: 1 }), "F");
	assert.equal(selectShellFollowUpPrompt({ followUpPrompt: "G", successPrompt: "S" }, { code: 1 }), "G");
	assert.equal(selectShellFollowUpPrompt({ followUpPrompt: "G", failurePrompt: "F" }, { code: 0 }), "G");
	assert.match(selectShellFollowUpPrompt({ wakeOn: "always" }, { code: 0 }), /Review this scheduled shell command result/);
});

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

test("formatRelativeTime shows at most two units and treats past or invalid times as due now", () => {
	assert.equal(formatRelativeTime(new Date(NOW.getTime() + 90061000).toISOString(), NOW), "in 1d 1h");
	assert.equal(formatRelativeTime(new Date(NOW.getTime() + 61000).toISOString(), NOW), "in 1m 1s");
	assert.equal(formatRelativeTime(new Date(NOW.getTime() + 3 * HOUR).toISOString(), NOW), "in 3h");
	assert.equal(formatRelativeTime(new Date(NOW.getTime() + 400).toISOString(), NOW), "in <1s");
	assert.equal(formatRelativeTime(NOW.toISOString(), NOW), "due now");
	assert.equal(formatRelativeTime("garbage", NOW), "due now");
});

test("formatAbsoluteTime says 'at' for today, 'tomorrow at' for tomorrow and a date otherwise", () => {
	assert.match(formatAbsoluteTime(new Date(2026, 6, 5, 18, 30).toISOString(), NOW), /^at \d{2}:\d{2}$/);
	assert.match(formatAbsoluteTime(new Date(2026, 6, 6, 8, 5).toISOString(), NOW), /^tomorrow at \d{2}:\d{2}$/);
	assert.match(formatAbsoluteTime(new Date(2026, 6, 20, 8, 5).toISOString(), NOW), /^on .+ at \d{2}:\d{2}$/);
	assert.equal(formatAbsoluteTime("garbage", NOW), "unknown");
});

test("formatTaskLine reports label, state, last status, expiry and schedule in a stable shape", () => {
	const interval = { ...make({ type: "interval", whenText: "5m", name: "Poller", expiresIn: "1d" }), lastStatus: "success", runCount: 2 };
	const line = formatTaskLine(interval, NOW);
	assert.match(line, /^- task_a Poller next=in 5m \(/);
	assert.match(line, /\[notify\/interval\] enabled status=pending runs=2 last=success expiresAt=2026-07-06T/);
	assert.match(line, /schedule=every 5m :: hello$/);

	const cron = { ...make({ type: "cron", whenText: "0 9 * * *", title: "Morning" }), enabled: false, nextRun: undefined };
	delete cron.runCount;
	const cronLine = formatTaskLine(cron, NOW);
	assert.match(cronLine, /^- task_a Morning next=no next run \[notify\/cron\] disabled status=pending runs=0 schedule=cron 0 9 \* \* \* :: hello$/);

	assert.match(formatTaskLine({ id: "x", action: "notify", type: "once", status: "pending", whenText: "soon", message: "m" }, NOW), /schedule=soon ::/);
	assert.match(formatTaskLine({ id: "x", action: "notify", type: "once", status: "pending", dueAt: "2026-07-05T13:00:00Z", message: "m" }, NOW), /schedule=2026-07-05T13:00:00Z ::/);
});

test("formatTaskList distinguishes active from all tasks, handles emptiness and can include run history", () => {
	assert.equal(formatTaskList([], NOW), "No active scheduled tasks.");
	assert.equal(formatTaskList([], NOW, { includeAll: true }), "No scheduled tasks.");
	const done = make({}, "task_done");
	done.status = "fired";
	done.enabled = false;
	const active = make({}, "task_live");
	assert.equal(formatTaskList([done], NOW), "No active scheduled tasks.");
	const activeOnly = formatTaskList([done, active], NOW);
	assert.match(activeOnly, /^Active scheduled tasks:\n- task_live /);
	assert.doesNotMatch(activeOnly, /task_done/);
	const all = formatTaskList([done, active], NOW, { includeAll: true });
	assert.match(all, /^Scheduled tasks:/);
	assert.match(all, /task_done/);
	assert.match(all, /task_live/);

	active.history = [
		{ attemptId: "a1", outcome: { status: "success" }, completedAt: "2026-07-05T11:00:00.000Z", durationMs: 12, wakeDisposition: "delivered" },
		{ attemptId: "a2", completedAt: "2026-07-05T11:05:00.000Z", durationMs: 3 },
	];
	const withHistory = formatTaskList([active], NOW, { includeHistory: true });
	assert.match(withHistory, /  · a1 success 2026-07-05T11:00:00.000Z \(12ms\) wake=delivered/);
	assert.match(withHistory, /  · a2 unknown 2026-07-05T11:05:00.000Z \(3ms\)$/);
	assert.doesNotMatch(formatTaskList([active], NOW), /a1/);

	active.history = [
		{ attemptId: "a3", outcome: { status: "error", exitCode: 127, killed: false }, completedAt: "2026-07-05T11:10:00.000Z", durationMs: 4, wakeDisposition: "suppressed" },
		{ attemptId: "a4", outcome: { status: "error", exitCode: 2, killed: true }, completedAt: "2026-07-05T11:15:00.000Z", durationMs: 5 },
		{ attemptId: "a5", outcome: { status: "success", exitCode: 0, killed: false }, completedAt: "2026-07-05T11:20:00.000Z", durationMs: 6 },
	];
	const withExitCodes = formatTaskList([active], NOW, { includeHistory: true });
	assert.match(withExitCodes, /  · a3 error exit=127 2026-07-05T11:10:00.000Z \(4ms\) wake=suppressed/);
	assert.match(withExitCodes, /  · a4 error exit=2 killed 2026-07-05T11:15:00.000Z \(5ms\)$/m);
	assert.match(withExitCodes, /  · a5 success exit=0 2026-07-05T11:20:00.000Z \(6ms\)$/);
});

test("the widget and list preserve pending order on ties after skipping missed cron runs", () => {
	const { pendingForDisplay } = require("../extensions/scheduler/domain/task-formatting.cjs");
	const makeCron = (id, offset) => ({
		id, type: "cron", status: "pending", schedule: "* * * * *",
		nextRun: new Date(+NOW + offset).toISOString(),
	});
	const tasks = [makeCron("recent", -60_000), makeCron("first", -120_000), makeCron("later", 120_000)];
	const snapshot = structuredClone(tasks);
	const shown = pendingForDisplay(tasks, NOW);
	assert.deepEqual(shown, core.withDisplayedNextRun(core.pendingTasks(tasks), NOW));
	assert.deepEqual(shown.map(task => task.id), ["first", "recent", "later"]);
	assert.deepEqual(tasks, snapshot);
});
