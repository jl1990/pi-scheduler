"use strict";

// Branch-focused behavior tests for scheduler-core.cjs: input validation, legacy-state
// normalization, catch-up selection, lifecycle edge cases and formatting.
process.env.TZ = "America/New_York";

const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const core = require("../extensions/scheduler/scheduler-core.cjs");

const {
	DAY,
	HOUR,
	MINUTE,
	canClaimTask,
	cancelScheduledTask,
	createScheduledTask,
	disableScheduledTask,
	dueTasks,
	enableScheduledTask,
	expireOverdueTasks,
	findTask,
	formatAbsoluteTime,
	formatRelativeTime,
	formatTaskLine,
	formatTaskList,
	markScheduledTaskCompleted,
	markScheduledTaskFailed,
	markScheduledTaskFired,
	markScheduledTaskRunning,
	normalizeBackoff,
	normalizeScope,
	normalizeStopOn,
	normalizeTask,
	normalizeWakeOn,
	parseCatchUpOptions,
	parseDurationMs,
	parseWhen,
	pendingTasks,
	recoverInterruptedTasks,
	sanitizeTasks,
	selectCatchUpCronTasks,
	selectShellFollowUpPrompt,
	shellResultFingerprint,
	shouldWakeForInterruptedShell,
	shouldWakeForShellResult,
	splitScheduleCommand,
	taskMatchesScope,
	taskSummary,
	updateScheduledTask,
	validateTaskSchedule,
} = core;

const NOW = new Date(2026, 6, 5, 12, 0, 0, 0);
const CORE_PATH = path.resolve(__dirname, "../extensions/scheduler/scheduler-core.cjs");

function make(input, id = "task_a") {
	return createScheduledTask({ action: "notify", whenText: "10m", message: "hello", ...input }, NOW, () => id);
}

function makeShell(input = {}, id = "task_s") {
	return createScheduledTask({ action: "shell", whenText: "10m", command: "echo hi", ...input }, NOW, () => id);
}

// ---------------------------------------------------------------------------
// croner loading (pnpm symlink fallback)
// ---------------------------------------------------------------------------

test("croner is still found when the extension is loaded through a symlink that hides the real node_modules", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "core-link-"));
	try {
		const link = path.join(dir, "linked-core.cjs");
		symlinkSync(CORE_PATH, link);
		// --preserve-symlinks makes Node resolve from the link path, like Pi's extension loader.
		const out = execFileSync(process.execPath, ["--preserve-symlinks", "-e", `console.log(typeof require(${JSON.stringify(link)}).parseWhen)`], { encoding: "utf8" });
		assert.equal(out.trim(), "function");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a croner load failure other than a missing croner module is not swallowed by the fallback", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "core-broken-"));
	try {
		copyFileSync(CORE_PATH, path.join(dir, "scheduler-core.cjs"));
		mkdirSync(path.join(dir, "node_modules", "croner"), { recursive: true });
		writeFileSync(path.join(dir, "node_modules", "croner", "index.js"), "throw new Error('croner is broken');");
		assert.throws(
			() => execFileSync(process.execPath, ["-e", `require(${JSON.stringify(path.join(dir, "scheduler-core.cjs"))})`], { encoding: "utf8", stdio: "pipe" }),
			(error) => /croner is broken/.test(String(error.stderr)),
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a missing transitive dependency inside croner is reported, not mistaken for croner being absent", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "core-transitive-"));
	try {
		copyFileSync(CORE_PATH, path.join(dir, "scheduler-core.cjs"));
		mkdirSync(path.join(dir, "node_modules", "croner"), { recursive: true });
		writeFileSync(path.join(dir, "node_modules", "croner", "index.js"), "require('some-other-missing-dep');");
		assert.throws(
			() => execFileSync(process.execPath, ["-e", `require(${JSON.stringify(path.join(dir, "scheduler-core.cjs"))})`], { encoding: "utf8", stdio: "pipe" }),
			(error) => /some-other-missing-dep/.test(String(error.stderr)),
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------
// Time parsing
// ---------------------------------------------------------------------------

test("parseWhen rejects an invalid reference date with a clear error", () => {
	assert.throws(() => parseWhen("5m", "not a date"), /Invalid date: not a date/);
});

test("parseWhen rejects empty input and prefix-only durations", () => {
	assert.throws(() => parseWhen("", NOW), /Scheduled time is required/);
	assert.throws(() => parseWhen(undefined, NOW), /Scheduled time is required/);
	assert.throws(() => parseWhen("in", NOW), /Could not parse scheduled time/);
	assert.equal(parseDurationMs("in "), null);
	assert.equal(parseDurationMs(""), null);
});

test("durations reject stray text, zero amounts and trailing garbage", () => {
	assert.equal(parseDurationMs("5m soon"), null);
	assert.equal(parseDurationMs("soon 5m"), null);
	assert.equal(parseDurationMs("0m"), null);
	assert.equal(parseDurationMs("1h and 30 minutes"), 90 * MINUTE);
	assert.equal(parseDurationMs("every 2 weeks, 1 day"), 15 * DAY);
});

test("'today' and 'tomorrow' clock expressions resolve to local wall-clock times", () => {
	assert.equal(parseWhen("today 11pm", NOW).dueAtMs, new Date(2026, 6, 5, 23, 0).getTime());
	assert.equal(parseWhen("today at 13:30", NOW).dueAtMs, new Date(2026, 6, 5, 13, 30).getTime());
	assert.equal(parseWhen("tomorrow 9am", NOW).dueAtMs, new Date(2026, 6, 6, 9, 0).getTime());
	assert.equal(parseWhen("tomorrow", NOW).dueAtMs, NOW.getTime() + DAY);
});

test("a 'today' time that has already passed is rejected rather than rolled to tomorrow", () => {
	assert.throws(() => parseWhen("today 9am", NOW), /in the past/);
	assert.throws(() => parseWhen("today", NOW), /in the past/);
});

test("a bare clock time that already passed today rolls over to tomorrow", () => {
	assert.equal(parseWhen("9:00am", NOW).dueAtMs, new Date(2026, 6, 6, 9, 0).getTime());
});

test("12am is midnight and 12pm is noon; out-of-range 12-hour and 24-hour values are not times", () => {
	assert.equal(parseWhen("tomorrow 12am", NOW).dueAtMs, new Date(2026, 6, 6, 0, 0).getTime());
	assert.equal(parseWhen("tomorrow 12pm", NOW).dueAtMs, new Date(2026, 6, 6, 12, 0).getTime());
	for (const bad of ["tomorrow 13pm", "tomorrow 0am", "tomorrow 24", "tomorrow at"]) {
		assert.throws(() => parseWhen(bad, NOW), /Could not parse scheduled time/, bad);
	}
	// 9:60 is rejected too (message differs because Date.parse's legacy fallback reads it as a past date).
	assert.throws(() => parseWhen("tomorrow 9:60", NOW), /Scheduled time is in the past|Could not parse/);
});

test("a bare hour is only a time when 'at' or a day word makes the intent explicit", () => {
	assert.throws(() => parseWhen("9", NOW), /Scheduled time is in the past|Could not parse/);
	assert.equal(parseWhen("at 15", NOW).dueAtMs, new Date(2026, 6, 5, 15, 0).getTime());
});

test("an impossible calendar date is rejected instead of silently rolling into the next month", () => {
	assert.throws(() => parseWhen("2026-02-30", NOW), /Could not parse scheduled time/);
	assert.throws(() => parseWhen("2026-13-01", NOW), /Could not parse scheduled time/);
});

test("year-only and year-month schedules mean local midnight like date-only ones", () => {
	assert.equal(parseWhen("2030", NOW).dueAtMs, new Date(2030, 0, 1).getTime());
	assert.equal(parseWhen("2030-06", NOW).dueAtMs, new Date(2030, 5, 1).getTime());
});

test("an absolute date in the past is rejected", () => {
	assert.throws(() => parseWhen("2020-01-01", NOW), /Scheduled time is in the past/);
});

// ---------------------------------------------------------------------------
// Normalizers
// ---------------------------------------------------------------------------

test("normalizers name the rejected value in their errors", () => {
	assert.throws(() => createScheduledTask({ action: "launch", whenText: "5m", message: "x" }, NOW), /Invalid scheduled action: launch/);
	assert.throws(() => createScheduledTask({ type: "weekly", whenText: "5m", message: "x" }, NOW), /Invalid schedule type: weekly/);
	assert.throws(() => normalizeScope("planet"), /Invalid scheduled task scope: planet/);
	assert.throws(() => normalizeWakeOn("sometimes"), /Invalid wakeOn value: sometimes/);
	assert.throws(() => normalizeStopOn("maybe"), /Invalid stopOn value: maybe/);
});

test("normalizer defaults depend on context: wakeOn follows prompts, scope is session, stopOn is never", () => {
	assert.equal(normalizeWakeOn(undefined, false), "never");
	assert.equal(normalizeWakeOn(undefined, true), "always");
	assert.equal(normalizeWakeOn("  FAILURE "), "failure");
	assert.equal(normalizeScope(undefined), "session");
	assert.equal(normalizeStopOn(undefined), "never");
});

test("maxRuns rejects non-positive and fractional values but treats blank as unlimited", () => {
	assert.equal(make({ maxRuns: "" }).maxRuns, undefined);
	assert.equal(make({ maxRuns: null }).maxRuns, undefined);
	assert.equal(make({ maxRuns: "3" }).maxRuns, 3);
	for (const bad of [0, -1, 1.5, "abc"]) {
		assert.throws(() => make({ maxRuns: bad }), /maxRuns must be a positive integer/, String(bad));
	}
});

test("timeoutMs rejects non-positive and non-numeric values and rounds fractions", () => {
	assert.equal(makeShell({ timeoutMs: null }).timeoutMs, undefined);
	assert.equal(makeShell({ timeoutMs: 1500.4 }).timeoutMs, 1500);
	for (const bad of [0, -5, "abc", Number.POSITIVE_INFINITY]) {
		assert.throws(() => makeShell({ timeoutMs: bad }), /timeoutMs must be a positive number/, String(bad));
	}
});

test("expiresIn must be a positive duration string inside the representable date range", () => {
	assert.throws(() => make({ expiresIn: 5000 }), /expiresIn must be a positive duration/);
	assert.throws(() => make({ expiresIn: "soon" }), /expiresIn must be a positive duration/);
	assert.throws(() => make({ expiresIn: "100000000w" }), /expiresIn must be a positive duration/);
	assert.equal(make({ expiresIn: "2h" }).expiresAt, new Date(NOW.getTime() + 2 * HOUR).toISOString());
});

// ---------------------------------------------------------------------------
// Backoff validation
// ---------------------------------------------------------------------------

test("backoff is only valid for interval schedules", () => {
	assert.throws(() => make({ backoff: { factor: 2, maxInterval: "1h" } }), /backoff requires an interval schedule/);
});

test("backoff must be an object with a factor above 1 and a max at or above the base interval", () => {
	const interval = (backoff) => make({ type: "interval", whenText: "5m", backoff });
	assert.throws(() => interval("fast"), /backoff must be an object/);
	assert.throws(() => interval({ factor: 1, maxInterval: "1h" }), /factor must be a finite number greater than 1/);
	assert.throws(() => interval({ factor: "x", maxInterval: "1h" }), /factor must be a finite number greater than 1/);
	assert.throws(() => interval({ factor: 2, maxInterval: "1m" }), /maxInterval must be at least the base interval/);
	assert.throws(() => interval({ factor: 2, maxInterval: "junk" }), /maxInterval must be at least the base interval/);
	assert.throws(() => interval({ factor: 2 }), /maxInterval must be at least the base interval/);
});

test("backoff max interval that would push the next run past the supported date range is rejected", () => {
	assert.throws(
		() => normalizeBackoff({ factor: 2, maxIntervalMs: 8.64e15 }, MINUTE, NOW),
		/exceeds the supported date range/,
	);
});

test("backoff accepts a numeric maxIntervalMs and rejects a current interval outside [base, max]", () => {
	assert.deepEqual(normalizeBackoff({ factor: 2, maxIntervalMs: HOUR }, MINUTE, NOW), { factor: 2, maxIntervalMs: HOUR, currentIntervalMs: MINUTE });
	assert.throws(() => normalizeBackoff({ factor: 2, maxIntervalMs: HOUR, currentIntervalMs: 1 }, MINUTE, NOW), /current interval is invalid/);
	assert.throws(() => normalizeBackoff({ factor: 2, maxIntervalMs: HOUR, currentIntervalMs: 2 * HOUR }, MINUTE, NOW), /current interval is invalid/);
	assert.equal(normalizeBackoff(undefined, MINUTE, NOW), undefined);
	assert.equal(normalizeBackoff(null, 0, NOW), undefined);
});

// ---------------------------------------------------------------------------
// validateTaskSchedule
// ---------------------------------------------------------------------------

test("validateTaskSchedule requires a schedule and rejects unparseable intervals and cron expressions", () => {
	assert.throws(() => validateTaskSchedule("once", "  ", NOW), /schedule is required/);
	assert.throws(() => validateTaskSchedule("interval", "whenever", NOW), /Invalid interval schedule: whenever/);
	assert.throws(() => validateTaskSchedule("cron", "not a cron", NOW), /Invalid cron schedule: not a cron/);
});

test("a cron expression that can never fire is reported as invalid", () => {
	assert.throws(() => validateTaskSchedule("cron", "0 0 31 2 *", NOW), /Invalid cron schedule/);
});

test("schedules beyond the representable date range are rejected with a range error", () => {
	assert.throws(() => validateTaskSchedule("once", "100000000w", NOW), /outside the supported date range/);
	assert.throws(() => validateTaskSchedule("interval", "100000000w", NOW), /outside the supported date range/);
});

test("createScheduledTask accepts the schedule from any of its documented input aliases", () => {
	for (const key of ["schedule", "whenText", "when", "due"]) {
		const task = createScheduledTask({ action: "notify", message: "x", [key]: "15m" }, NOW, () => "t");
		assert.equal(task.nextRun, new Date(NOW.getTime() + 15 * MINUTE).toISOString(), key);
	}
	assert.throws(() => createScheduledTask({ action: "notify", message: "x" }, NOW), /schedule is required/);
});

// ---------------------------------------------------------------------------
// splitScheduleCommand
// ---------------------------------------------------------------------------

test("splitScheduleCommand explains usage when empty or when nothing can be split", () => {
	assert.throws(() => splitScheduleCommand("", NOW), /Usage: \/schedule/);
	assert.throws(() => splitScheduleCommand("notify blah blah blah", NOW), /Could not split scheduled task/);
	assert.throws(() => splitScheduleCommand("5m", NOW), /Could not split scheduled task/);
});

test("splitScheduleCommand with a '::' separator requires both a schedule and a payload", () => {
	assert.throws(() => splitScheduleCommand(":: payload", NOW), /Usage with separator/);
	assert.throws(() => splitScheduleCommand("5m ::   ", NOW), /Usage with separator/);
});

test("splitScheduleCommand with a separator understands action, type and 'every' prefixes", () => {
	assert.deepEqual(splitScheduleCommand("shell every 5m :: echo hi", NOW), { action: "shell", type: "interval", schedule: "5m", whenText: "5m", payload: "echo hi" });
	assert.deepEqual(splitScheduleCommand("prompt cron */5 * * * * :: check", NOW), { action: "prompt", type: "cron", schedule: "*/5 * * * *", whenText: "*/5 * * * *", payload: "check" });
	assert.deepEqual(splitScheduleCommand("once 10m :: ping", NOW), { action: "notify", type: "once", schedule: "10m", whenText: "10m", payload: "ping" });
	assert.throws(() => splitScheduleCommand("notify gibberish :: x", NOW), /Could not parse scheduled time/);
});

test("splitScheduleCommand without a separator picks the longest valid schedule prefix", () => {
	assert.deepEqual(splitScheduleCommand("5m 10m remember this", NOW), { action: "notify", type: "once", schedule: "5m 10m", whenText: "5m 10m", payload: "remember this" });
	assert.deepEqual(splitScheduleCommand("prompt every 1h review PRs", NOW), { action: "prompt", type: "interval", schedule: "1h", whenText: "1h", payload: "review PRs" });
	assert.equal(splitScheduleCommand("once 5m ping", NOW).payload, "ping");
});

test("splitScheduleCommand refuses to guess where a cron expression ends without a separator", () => {
	assert.throws(() => splitScheduleCommand("cron 0 9 * * 1 builds", NOW), /Cron schedules need a separator/);
});

// ---------------------------------------------------------------------------
// createScheduledTask
// ---------------------------------------------------------------------------

test("stopOn is rejected for non-shell tasks at creation", () => {
	assert.throws(() => make({ stopOn: "success" }), /stopOn is only supported for shell/);
});

test("optional descriptive fields and location are trimmed and stored", () => {
	const task = make({ title: "  My  title ", name: " nm ", description: " some   text ", cwd: "/work", sessionFile: "/s/1.jsonl", maxRuns: 2, scope: "cwd" });
	assert.equal(task.title, "My title");
	assert.equal(task.name, "nm");
	assert.equal(task.description, "some text");
	assert.equal(task.cwd, "/work");
	assert.equal(task.sessionFile, "/s/1.jsonl");
	assert.equal(task.maxRuns, 2);
	assert.equal(task.scope, "cwd");
});

test("a task created disabled has no next run until it is enabled", () => {
	const task = make({ enabled: false });
	assert.equal(task.enabled, false);
	assert.equal(task.nextRun, undefined);
	assert.ok(task.dueAt);
});

test("each action requires its own payload with a specific error", () => {
	assert.throws(() => createScheduledTask({ action: "notify", whenText: "5m" }, NOW), /message is required for notify/);
	assert.throws(() => createScheduledTask({ action: "prompt", whenText: "5m" }, NOW), /prompt is required for prompt/);
	assert.throws(() => createScheduledTask({ action: "shell", whenText: "5m" }, NOW), /command is required for shell/);
	assert.throws(() => createScheduledTask({ action: "message", whenText: "5m" }, NOW), /message is required for message/);
});

test("a single payload field feeds whichever action needs it", () => {
	assert.equal(createScheduledTask({ action: "prompt", whenText: "5m", payload: "p" }, NOW).prompt, "p");
	assert.equal(createScheduledTask({ action: "shell", whenText: "5m", payload: "ls" }, NOW).command, "ls");
	assert.equal(createScheduledTask({ action: "prompt", whenText: "5m", message: "m" }, NOW).prompt, "m");
});

test("shell tasks wake only when asked, defaulting to always once a follow-up prompt exists", () => {
	assert.equal(makeShell().wakeOn, "never");
	assert.equal(makeShell({ followUpPrompt: "look" }).wakeOn, "always");
	const task = makeShell({ followUpPrompt: " a ", successPrompt: " b ", failurePrompt: " c ", wakeOn: "failure", stopOn: "success" });
	assert.deepEqual([task.followUpPrompt, task.successPrompt, task.failurePrompt, task.wakeOn, task.stopOn], ["a", "b", "c", "failure", "success"]);
});

test("message tasks record triggerTurn only when it was provided", () => {
	assert.equal(createScheduledTask({ action: "message", whenText: "5m", message: "m" }, NOW).triggerTurn, undefined);
	assert.equal(createScheduledTask({ action: "message", whenText: "5m", message: "m", triggerTurn: 1 }, NOW).triggerTurn, true);
	assert.equal(createScheduledTask({ action: "message", whenText: "5m", message: "m", triggerTurn: 0 }, NOW).triggerTurn, false);
});

test("the default id generator embeds the creation time and is unique per call", () => {
	const a = createScheduledTask({ action: "notify", whenText: "5m", message: "x" }, NOW);
	const b = createScheduledTask({ action: "notify", whenText: "5m", message: "x" }, NOW);
	assert.match(a.id, new RegExp(`^task_${NOW.getTime().toString(36)}_[a-z0-9]+$`));
	assert.notEqual(a.id, b.id);
});

test("taskSummary truncates long payloads to 100 characters and is empty without a payload", () => {
	assert.equal(taskSummary({ message: "x".repeat(150) }), `${"x".repeat(97)}...`);
	assert.equal(taskSummary({ message: "x".repeat(100) }).length, 100);
	assert.equal(taskSummary({}), "");
	assert.equal(taskSummary({ command: "ls", message: "m" }), "ls");
});

// ---------------------------------------------------------------------------
// normalizeTask / sanitizeTasks (persisted state recovery)
// ---------------------------------------------------------------------------

test("sanitizeTasks ignores non-array state and drops entries that are not tasks", () => {
	assert.deepEqual(sanitizeTasks(null, NOW), []);
	assert.deepEqual(sanitizeTasks({}, NOW), []);
	const good = make();
	const result = sanitizeTasks([null, "str", { id: 5, action: "notify", schedule: "5m" }, { id: "x", action: "bogus", schedule: "5m" }, { id: "y", action: "notify" }, good], NOW);
	assert.deepEqual(result.map((task) => task.id), ["task_a"]);
});

test("a task with an unknown type is treated as a one-shot rather than discarded", () => {
	const task = normalizeTask({ id: "t", action: "notify", type: "weekly", schedule: "10m", message: "m" }, NOW);
	assert.equal(task.type, "once");
	assert.equal(task.status, "pending");
});

test("legacy one-shot tasks whose due time passed are kept for missed-run handling", () => {
	const task = normalizeTask({ id: "t", action: "notify", schedule: "2020-01-01T00:00:00Z", dueAt: "2020-01-01T00:00:00.000Z", message: "m" }, NOW);
	assert.ok(task);
	assert.equal(task.nextRun, "2020-01-01T00:00:00.000Z");
});

test("a recurring task with a schedule that no longer parses is dropped", () => {
	assert.equal(normalizeTask({ id: "t", action: "notify", type: "interval", schedule: "garbage", dueAt: "2026-07-05T12:00:00.000Z" }, NOW), undefined);
	assert.equal(normalizeTask({ id: "t", action: "notify", type: "once", schedule: "garbage", dueAt: "nonsense" }, NOW), undefined);
});

test("scope for legacy tasks is inferred from the location they remember", () => {
	const base = { action: "notify", schedule: "10m", message: "m" };
	assert.equal(normalizeTask({ id: "a", ...base, sessionFile: "/s" }, NOW).scope, "session");
	assert.equal(normalizeTask({ id: "b", ...base, cwd: "/w" }, NOW).scope, "cwd");
	assert.equal(normalizeTask({ id: "c", ...base }, NOW).scope, "global");
	assert.equal(normalizeTask({ id: "d", ...base, scope: "bogus", cwd: "/w" }, NOW).scope, "cwd");
	assert.equal(normalizeTask({ id: "e", ...base, scope: "cwd", sessionFile: "/s" }, NOW).scope, "cwd");
});

test("normalizeTask repairs bad bookkeeping fields without losing the task", () => {
	const task = normalizeTask({
		id: "t", action: "notify", schedule: "10m", message: "m", status: "weird", runCount: -3, createdAt: "garbage",
		lastStatus: "odd", enabled: false, history: "nope",
	}, NOW);
	assert.equal(task.status, "pending");
	assert.equal(task.runCount, 0);
	assert.equal(task.createdAt, NOW.toISOString());
	assert.equal(task.lastStatus, undefined);
	assert.equal(task.enabled, false);
	assert.equal(task.nextRun, undefined);
	assert.equal("history" in task, false);
});

test("terminal legacy tasks without an enabled flag come back disabled with no next run", () => {
	const task = normalizeTask({ id: "t", action: "notify", schedule: "10m", message: "m", status: "fired", dueAt: "2026-07-05T12:10:00.000Z" }, NOW);
	assert.equal(task.enabled, false);
	assert.equal(task.nextRun, undefined);
	assert.equal(task.dueAt, "2026-07-05T12:10:00.000Z");
});

test("an unparseable persisted expiresAt fails the task visibly instead of running it forever", () => {
	const task = normalizeTask({ id: "t", action: "notify", schedule: "10m", message: "m", expiresAt: "garbage" }, NOW);
	assert.equal(task.status, "failed");
	assert.equal(task.enabled, false);
	assert.equal(task.lastError, "Invalid persisted expiresAt");
	assert.equal(task.expiresAt, undefined);
	const ok = normalizeTask({ id: "t", action: "notify", schedule: "10m", message: "m", expiresAt: "2026-08-01T00:00:00Z" }, NOW);
	assert.equal(ok.expiresAt, "2026-08-01T00:00:00.000Z");
});

test("an invalid persisted maxRuns fails the task and says why", () => {
	const task = normalizeTask({ id: "t", action: "notify", schedule: "10m", message: "m", maxRuns: 0 }, NOW);
	assert.equal(task.status, "failed");
	assert.equal(task.enabled, false);
	assert.match(task.lastError, /Invalid persisted maxRuns: maxRuns must be a positive integer/);
	assert.equal("maxRuns" in task, false);
	assert.equal(normalizeTask({ id: "t", action: "notify", schedule: "10m", message: "m", maxRuns: 4 }, NOW).maxRuns, 4);
});

test("an invalid persisted backoff fails the task; backoff on non-interval tasks is dropped", () => {
	const bad = normalizeTask({ id: "t", action: "notify", type: "interval", schedule: "5m", message: "m", backoff: { factor: 0.5, maxIntervalMs: HOUR } }, NOW);
	assert.equal(bad.status, "failed");
	assert.equal(bad.enabled, false);
	assert.equal(bad.backoff, undefined);
	assert.match(bad.lastError, /backoff.factor/);
	const once = normalizeTask({ id: "t", action: "notify", schedule: "5m", message: "m", backoff: { factor: 2, maxIntervalMs: HOUR } }, NOW);
	assert.equal("backoff" in once, false);
	const good = normalizeTask({ id: "t", action: "notify", type: "interval", schedule: "5m", message: "m", backoff: { factor: 2, maxIntervalMs: HOUR } }, NOW);
	assert.equal(good.backoff.currentIntervalMs, 5 * MINUTE);
});

test("shell tasks are repaired on load: wakeOn fallback, fingerprint shape and invalid stopOn", () => {
	const base = { id: "t", action: "shell", schedule: "10m", command: "ls" };
	assert.equal(normalizeTask({ ...base, wakeOn: "bogus" }, NOW).wakeOn, "never");
	assert.equal(normalizeTask({ ...base, wakeOn: "bogus", failurePrompt: "f" }, NOW).wakeOn, "always");
	const cleaned = normalizeTask({ ...base, lastResultFingerprint: "short", wakeOnChangeKey: 5, wakeOnChangeRevision: 7 }, NOW);
	assert.equal("lastResultFingerprint" in cleaned, false);
	assert.equal("wakeOnChangeKey" in cleaned, false);
	assert.equal("wakeOnChangeRevision" in cleaned, false);
	const fp = "a".repeat(64);
	const kept = normalizeTask({ ...base, lastResultFingerprint: fp, wakeOnChangeKey: "k", wakeOnChangeRevision: "r" }, NOW);
	assert.deepEqual([kept.lastResultFingerprint, kept.wakeOnChangeKey, kept.wakeOnChangeRevision], [fp, "k", "r"]);
	const badStop = normalizeTask({ ...base, stopOn: "sometimes" }, NOW);
	assert.equal(badStop.status, "failed");
	assert.equal(badStop.enabled, false);
	assert.equal(badStop.stopOn, "never");
	assert.equal(badStop.nextRun, undefined);
	assert.match(badStop.lastError, /Invalid stopOn value: sometimes/);
	assert.equal("stopOn" in normalizeTask({ id: "n", action: "notify", schedule: "10m", message: "m", stopOn: "success" }, NOW), false);
});

test("history entries are sanitized on load: invalid ones dropped, duplicates collapsed, strings capped", () => {
	const entry = (attemptId, extra = {}) => ({
		attemptId, startedAt: "2026-07-05T11:00:00Z", completedAt: "2026-07-05T11:00:05Z", durationMs: 5000,
		outcome: { status: "success", exitCode: 0 }, ...extra,
	});
	const task = normalizeTask({
		id: "t", action: "notify", schedule: "10m", message: "m",
		history: [
			null, entry(""), entry("x".repeat(129)), entry("bad-date", { startedAt: "nope" }), entry("bad-dur", { durationMs: -1 }), entry("bad-status", { outcome: { status: "weird" } }),
			entry("a", { wakeReason: "w".repeat(200), wakeDisposition: "delivered", wakeError: "e".repeat(2000), outcome: { status: "error", error: "z".repeat(2000), killed: true, exitCode: 2 } }),
			entry("dup", { wakeDisposition: "bogus" }),
			entry("dup", { wakeDisposition: "suppressed" }),
			entry("i", { outcome: { status: "interrupted" }, ownerSessionFile: "/s.jsonl" }),
		],
	}, NOW);
	assert.deepEqual(task.history.map((h) => h.attemptId), ["a", "dup", "i"]);
	const [a, dup, i] = task.history;
	assert.equal(dup.wakeDisposition, "suppressed", "a duplicate attempt id collapses to a single entry");
	assert.equal(a.wakeReason.length, 120);
	assert.equal(a.wakeError.length, 1000);
	assert.equal(a.outcome.error.length, 1000);
	assert.equal(a.outcome.killed, true);
	assert.equal(a.outcome.exitCode, 2);
	assert.equal(a.wakeDisposition, "delivered");
	assert.equal(i.ownerSessionFile, "/s.jsonl");
	assert.equal(a.ownerSessionFile, undefined);
});

test("only the ten most recent history entries survive normalization", () => {
	const history = Array.from({ length: 12 }, (_, n) => ({
		attemptId: `h${n}`, startedAt: "2026-07-05T11:00:00Z", completedAt: "2026-07-05T11:00:05Z", durationMs: 1, outcome: { status: "success" },
	}));
	const task = normalizeTask({ id: "t", action: "notify", schedule: "10m", message: "m", history }, NOW);
	assert.deepEqual(task.history.map((h) => h.attemptId), history.slice(2).map((h) => h.attemptId));
});

// ---------------------------------------------------------------------------
// Scope, ordering, claims, expiry
// ---------------------------------------------------------------------------

test("taskMatchesScope: global always, cwd needs equal cwd, session needs equal session file", () => {
	assert.equal(taskMatchesScope({ scope: "global" }), true);
	assert.equal(taskMatchesScope({ scope: "cwd", cwd: "/a" }, { cwd: "/a" }), true);
	assert.equal(taskMatchesScope({ scope: "cwd", cwd: "/a" }, { cwd: "/b" }), false);
	assert.equal(taskMatchesScope({ scope: "cwd", cwd: "/a" }), false);
	assert.equal(taskMatchesScope({ scope: "cwd" }, { cwd: "/a" }), false);
	assert.equal(taskMatchesScope({ sessionFile: "/s" }, { sessionFile: "/s" }), true);
	assert.equal(taskMatchesScope({ scope: "session", sessionFile: "/s" }, { sessionFile: "/t" }), false);
	assert.equal(taskMatchesScope({ scope: "session" }, {}), false);
	assert.equal(taskMatchesScope({ scope: "session", sessionFile: "/s" }), false);
});

test("pendingTasks sorts by next run, falling back to dueAt and putting undated tasks last", () => {
	const tasks = [
		{ id: "none", status: "pending" },
		{ id: "late", status: "pending", nextRun: "2026-07-06T00:00:00Z" },
		{ id: "due-only", status: "pending", dueAt: "2026-07-05T13:00:00Z" },
		{ id: "bad", status: "pending", nextRun: "garbage" },
		{ id: "off", status: "pending", enabled: false, nextRun: "2026-07-05T00:00:00Z" },
		{ id: "done", status: "fired", nextRun: "2026-07-05T00:00:00Z" },
	];
	assert.deepEqual(pendingTasks(tasks).map((t) => t.id), ["due-only", "late", "none", "bad"]);
});

test("canClaimTask is false for an unparseable expiry and true once there is none", () => {
	assert.equal(canClaimTask({}, NOW), true);
	assert.equal(canClaimTask(undefined, NOW), true);
	assert.equal(canClaimTask({ expiresAt: "garbage" }, NOW), false);
	assert.equal(canClaimTask({ expiresAt: new Date(NOW.getTime() + 1).toISOString() }, NOW), true);
	assert.equal(canClaimTask({ expiresAt: NOW.toISOString() }, NOW), false);
});

test("expireOverdueTasks leaves running, terminal, undated and unparseable-expiry tasks alone", () => {
	const past = new Date(NOW.getTime() - 1000).toISOString();
	const tasks = [
		{ id: "run", status: "running", expiresAt: past, enabled: true },
		{ id: "fired", status: "fired", expiresAt: past },
		{ id: "none", status: "pending" },
		{ id: "bad", status: "pending", expiresAt: "garbage" },
		{ id: "future", status: "pending", expiresAt: new Date(NOW.getTime() + 1000).toISOString() },
		{ id: "over", status: "pending", enabled: true, expiresAt: past, nextRun: "x" },
	];
	const expired = expireOverdueTasks(tasks, NOW);
	assert.deepEqual(expired.map((t) => t.id), ["over"]);
	assert.equal(tasks[5].status, "expired");
	assert.equal(tasks[5].enabled, false);
	assert.equal(tasks[5].nextRun, undefined);
	assert.equal(tasks[5].expiredAt, NOW.toISOString());
});

test("dueTasks returns only pending, claimable tasks whose next run (or dueAt) has arrived", () => {
	const t = (id, extra) => ({ id, status: "pending", enabled: true, ...extra });
	const tasks = [
		t("due", { nextRun: new Date(NOW.getTime() - 1).toISOString() }),
		t("due-at", { dueAt: new Date(NOW.getTime()).toISOString() }),
		t("future", { nextRun: new Date(NOW.getTime() + 1).toISOString() }),
		t("expired", { nextRun: new Date(NOW.getTime() - 1).toISOString(), expiresAt: NOW.toISOString() }),
		t("running", { status: "running", nextRun: new Date(NOW.getTime() - 1).toISOString() }),
	];
	assert.deepEqual(dueTasks(tasks, NOW).map((x) => x.id).sort(), ["due", "due-at"]);
});

// ---------------------------------------------------------------------------
// Catch-up selection
// ---------------------------------------------------------------------------

test("parseCatchUpOptions falls back to defaults for blank, negative, fractional and overflowing values", () => {
	assert.deepEqual(parseCatchUpOptions(), { windowHours: 24, maxFire: 5 });
	assert.deepEqual(parseCatchUpOptions({ PI_SCHEDULER_CATCHUP_WINDOW_H: "", PI_SCHEDULER_CATCHUP_MAX: "" }), { windowHours: 24, maxFire: 5 });
	assert.deepEqual(parseCatchUpOptions({ PI_SCHEDULER_CATCHUP_WINDOW_H: "-1", PI_SCHEDULER_CATCHUP_MAX: "1.5" }), { windowHours: 24, maxFire: 5 });
	assert.deepEqual(parseCatchUpOptions({ PI_SCHEDULER_CATCHUP_WINDOW_H: "1e999", PI_SCHEDULER_CATCHUP_MAX: "abc" }), { windowHours: 24, maxFire: 5 });
	assert.deepEqual(parseCatchUpOptions({ PI_SCHEDULER_CATCHUP_WINDOW_H: " 6 ", PI_SCHEDULER_CATCHUP_MAX: " 0 " }), { windowHours: 6, maxFire: 0 });
	assert.deepEqual(parseCatchUpOptions({ PI_SCHEDULER_CATCHUP_WINDOW_H: 2, PI_SCHEDULER_CATCHUP_MAX: 3 }), { windowHours: 2, maxFire: 3 });
	assert.deepEqual(parseCatchUpOptions({ PI_SCHEDULER_CATCHUP_WINDOW_H: "1e305" }).windowHours, 24);
});

function cronTask(id, schedule, nextRun, extra = {}) {
	return { id, type: "cron", schedule, status: "pending", enabled: true, nextRun, ...extra };
}

test("catch-up selects nothing when disabled by options (zero fires, negative or non-finite window)", () => {
	const tasks = [cronTask("c", "0 * * * *", new Date(NOW.getTime() - 3 * HOUR).toISOString())];
	assert.deepEqual(selectCatchUpCronTasks(tasks, NOW, { windowHours: 24, maxFire: 0 }), []);
	assert.deepEqual(selectCatchUpCronTasks(tasks, NOW, { windowHours: -1, maxFire: 5 }), []);
	assert.deepEqual(selectCatchUpCronTasks(tasks, NOW, { windowHours: Number.NaN, maxFire: 5 }), []);
	assert.deepEqual(selectCatchUpCronTasks(tasks, NOW, { windowHours: 1e305, maxFire: 5 }), []);
	assert.deepEqual(selectCatchUpCronTasks(tasks, NOW, {}), []);
});

test("catch-up reports the latest missed slot, newest first, limited to maxFire and the window", () => {
	const old = new Date(NOW.getTime() - 3 * HOUR).toISOString();
	const tasks = [
		cronTask("hourly", "0 * * * *", old),
		cronTask("quarter", "*/15 * * * *", old),
		cronTask("ancient", "0 0 1 1 *", new Date(NOW.getTime() - 3 * DAY).toISOString()),
	];
	const picked = selectCatchUpCronTasks(tasks, NOW, { windowHours: 24, maxFire: 1 });
	assert.equal(picked.length, 1);
	assert.equal(picked[0].task.id, "quarter", "the most recent missed slot wins");
	const both = selectCatchUpCronTasks(tasks, NOW, { windowHours: 24, maxFire: 5 }).map((e) => e.task.id);
	assert.deepEqual(both.sort(), ["hourly", "quarter"].sort());
});

test("catch-up ignores tasks that are not due, not cron, disabled, running or expired", () => {
	const old = new Date(NOW.getTime() - 3 * HOUR).toISOString();
	const tasks = [
		cronTask("future", "0 * * * *", new Date(NOW.getTime() + HOUR).toISOString()),
		cronTask("nodate", "0 * * * *", undefined),
		{ ...cronTask("interval", "5m", old), type: "interval" },
		cronTask("off", "0 * * * *", old, { enabled: false }),
		cronTask("running", "0 * * * *", old, { status: "running" }),
		cronTask("expired", "0 * * * *", old, { expiresAt: new Date(NOW.getTime() - 1).toISOString() }),
	];
	assert.deepEqual(selectCatchUpCronTasks(tasks, NOW, { windowHours: 24, maxFire: 5 }), []);
});

test("catch-up falls back to the persisted slot when it does not align with the cron grid", () => {
	// 09:30 is not a slot of "0 9 * * *"; the latest real slot (09:00) predates it.
	const persisted = new Date(2026, 6, 5, 9, 30);
	const [entry] = selectCatchUpCronTasks([cronTask("odd", "0 9 * * *", persisted.toISOString())], NOW, { windowHours: 24, maxFire: 5 });
	assert.equal(entry.missedAt.getTime(), persisted.getTime());
});

test("catch-up skips a cron task whose expression no longer parses", () => {
	const old = new Date(NOW.getTime() - HOUR).toISOString();
	assert.deepEqual(selectCatchUpCronTasks([cronTask("bad", "not cron", old)], NOW, { windowHours: 24, maxFire: 5 }), []);
});

// ---------------------------------------------------------------------------
// findTask and task operations
// ---------------------------------------------------------------------------

test("findTask prefers an exact id over a prefix, and reports every ambiguous match", () => {
	const tasks = [{ id: "task_ab" }, { id: "task_abc" }, { id: "task_abd" }];
	assert.equal(findTask(tasks, "task_ab").id, "task_ab");
	assert.equal(findTask(tasks, " task_ab ").id, "task_ab", "surrounding whitespace is ignored");
	assert.throws(() => findTask(tasks, "task_a"), /prefix is ambiguous: task_a \(matches task_ab, task_abc, task_abd\)/);
	assert.equal(findTask(tasks, "task_abc").id, "task_abc");
	assert.equal(findTask(tasks, "nothing"), undefined);
	assert.throws(() => findTask(tasks, ""), /id or prefix is required/);
});

test("every operation reports an unknown task id the same way", () => {
	const tasks = [make()];
	for (const op of [cancelScheduledTask, disableScheduledTask, enableScheduledTask, markScheduledTaskRunning, markScheduledTaskCompleted, markScheduledTaskFired, markScheduledTaskFailed]) {
		assert.throws(() => op(tasks, "nope", NOW), /Scheduled task not found: nope/, op.name);
	}
	assert.throws(() => updateScheduledTask(tasks, "nope", {}, NOW), /Scheduled task not found: nope/);
});

test("cancelling twice is an error and a cancelled one-shot cannot be cancelled again", () => {
	const tasks = [make()];
	cancelScheduledTask(tasks, "task_a", NOW);
	assert.equal(tasks[0].status, "cancelled");
	assert.equal(tasks[0].enabled, false);
	assert.equal(tasks[0].cancelledAt, NOW.toISOString());
	assert.throws(() => cancelScheduledTask(tasks, "task_a", NOW), /already cancelled/);
});

test("disable and cancel on a running shell task request a stop on that exact claim", () => {
	const disabled = [makeShell()];
	markScheduledTaskRunning(disabled, "task_s", NOW, { runOwner: { attemptId: "att-1" } });
	disableScheduledTask(disabled, "task_s", NOW);
	assert.equal(disabled[0].runOwner.stopRequested, true);
	assert.equal(disabled[0].disabledAt, NOW.toISOString());

	const cancelled = [makeShell()];
	markScheduledTaskRunning(cancelled, "task_s", NOW, { runOwner: { attemptId: "att-2" } });
	cancelScheduledTask(cancelled, "task_s", NOW);
	assert.equal(cancelled[0].runOwner.stopRequested, true);

	const notify = [make()];
	markScheduledTaskRunning(notify, "task_a", NOW, { runOwner: { attemptId: "att-3" } });
	disableScheduledTask(notify, "task_a", NOW);
	assert.equal(notify[0].runOwner.stopRequested, undefined);
});

test("enabling an expired task is refused until expiresIn is renewed", () => {
	const past = new Date(NOW.getTime() - 1000).toISOString();
	const tasks = [make({ expiresIn: "1h" })];
	tasks[0].status = "expired";
	assert.throws(() => enableScheduledTask(tasks, "task_a", NOW), /is expired; renew expiresIn before enabling/);
	tasks[0].status = "pending";
	tasks[0].expiresAt = past;
	assert.throws(() => enableScheduledTask(tasks, "task_a", NOW), /is expired; renew expiresIn before enabling/);
});

test("enabling revives cancelled, failed and fired tasks with a fresh next run and clears stopReason", () => {
	for (const status of ["cancelled", "failed", "fired"]) {
		const tasks = [make()];
		tasks[0].status = status;
		tasks[0].enabled = false;
		tasks[0].stopReason = "because";
		tasks[0].nextRun = undefined;
		enableScheduledTask(tasks, "task_a", NOW);
		assert.equal(tasks[0].status, "pending", status);
		assert.equal(tasks[0].enabled, true);
		assert.equal(tasks[0].stopReason, undefined);
		assert.equal(tasks[0].nextRun, new Date(NOW.getTime() + 10 * MINUTE).toISOString());
	}
});

test("enabling an interval task resets backoff to the base interval; an invalid saved backoff blocks enabling", () => {
	const tasks = [make({ type: "interval", whenText: "5m", backoff: { factor: 2, maxInterval: "1h" } })];
	tasks[0].backoff.currentIntervalMs = 40 * MINUTE;
	tasks[0].enabled = false;
	enableScheduledTask(tasks, "task_a", NOW);
	assert.equal(tasks[0].backoff.currentIntervalMs, 5 * MINUTE);
	assert.equal(tasks[0].intervalMs, 5 * MINUTE);
	tasks[0].backoff.factor = 1;
	assert.throws(() => enableScheduledTask(tasks, "task_a", NOW), /backoff.factor/);
});

test("removeScheduledTask removes exactly the matched task", () => {
	const tasks = [make({}, "task_a"), make({}, "task_b")];
	const removed = core.removeScheduledTask(tasks, "task_b");
	assert.equal(removed.id, "task_b");
	assert.deepEqual(tasks.map((t) => t.id), ["task_a"]);
	assert.throws(() => core.removeScheduledTask(tasks, "task_b"), /not found/);
});

// ---------------------------------------------------------------------------
// updateScheduledTask
// ---------------------------------------------------------------------------

test("update rejects stopOn on non-shell tasks and bad backoff shapes", () => {
	const tasks = [make()];
	assert.throws(() => updateScheduledTask(tasks, "task_a", { stopOn: "success" }, NOW), /stopOn is only supported for shell/);
	const intervals = [make({ type: "interval", whenText: "5m" })];
	assert.throws(() => updateScheduledTask(intervals, "task_a", { backoff: "fast" }, NOW), /backoff must be an object/);
});

test("update can install and then clear backoff on an interval task", () => {
	const tasks = [make({ type: "interval", whenText: "5m" })];
	updateScheduledTask(tasks, "task_a", { backoff: { factor: 3, maxInterval: "2h" } }, NOW);
	assert.deepEqual(tasks[0].backoff, { factor: 3, maxIntervalMs: 2 * HOUR, currentIntervalMs: 5 * MINUTE });
	updateScheduledTask(tasks, "task_a", { backoff: null }, NOW);
	assert.equal("backoff" in tasks[0], false);
});

test("renewing expiry revives an expired task; null clears expiry; enabled=false keeps it disabled", () => {
	const tasks = [make({ expiresIn: "1h" })];
	tasks[0].status = "expired";
	tasks[0].enabled = false;
	tasks[0].expiredAt = NOW.toISOString();
	updateScheduledTask(tasks, "task_a", { expiresIn: "2h" }, NOW);
	assert.equal(tasks[0].status, "pending");
	assert.equal(tasks[0].enabled, true);
	assert.equal(tasks[0].expiredAt, undefined);
	assert.equal(tasks[0].expiresAt, new Date(NOW.getTime() + 2 * HOUR).toISOString());

	updateScheduledTask(tasks, "task_a", { expiresIn: null }, NOW);
	assert.equal("expiresAt" in tasks[0], false);

	tasks[0].status = "expired";
	updateScheduledTask(tasks, "task_a", { expiresIn: "1h", enabled: false }, NOW);
	assert.equal(tasks[0].status, "pending");
	assert.equal(tasks[0].enabled, false);
});

test("update refuses to enable an expired task without a renewal", () => {
	const tasks = [make({ expiresIn: "1h" })];
	tasks[0].expiresAt = new Date(NOW.getTime() - 1).toISOString();
	assert.throws(() => updateScheduledTask(tasks, "task_a", { enabled: true }, NOW), /is expired; renew expiresIn before enabling/);
	tasks[0].expiresAt = undefined;
	tasks[0].status = "expired";
	assert.throws(() => updateScheduledTask(tasks, "task_a", { enabled: true }, NOW), /is expired; renew expiresIn before enabling/);
});

test("enabling via update revives a failed or cancelled task and clears its stop reason", () => {
	for (const status of ["cancelled", "failed", "fired"]) {
		const tasks = [make()];
		Object.assign(tasks[0], { status, enabled: false, stopReason: "r", nextRun: undefined });
		updateScheduledTask(tasks, "task_a", { enabled: true }, NOW);
		assert.equal(tasks[0].status, "pending", status);
		assert.equal(tasks[0].stopReason, undefined);
		assert.ok(tasks[0].nextRun);
	}
});

test("disabling a running shell task via update requests a stop", () => {
	const tasks = [makeShell()];
	markScheduledTaskRunning(tasks, "task_s", NOW, { runOwner: { attemptId: "a" } });
	updateScheduledTask(tasks, "task_s", { enabled: false }, NOW);
	assert.equal(tasks[0].runOwner.stopRequested, true);
	assert.equal(tasks[0].enabled, false);
});

test("changing the action or type bumps the execution revision so in-flight attempts are superseded", () => {
	const tasks = [makeShell()];
	const before = tasks[0].executionRevision;
	updateScheduledTask(tasks, "task_s", { action: "prompt", prompt: "look" }, NOW);
	assert.equal(tasks[0].action, "prompt");
	assert.notEqual(tasks[0].executionRevision, before);
	assert.equal("stopOn" in tasks[0], false, "non-shell tasks never keep stopOn");
	updateScheduledTask(tasks, "task_s", { scope: "global", type: "once", schedule: "20m" }, NOW);
	assert.equal(tasks[0].scope, "global");
});

test("descriptive field updates are trimmed", () => {
	const tasks = [make()];
	updateScheduledTask(tasks, "task_a", { name: " n ", title: " t ", description: " d  x ", message: " m ", prompt: " p ", maxRuns: 3 }, NOW);
	assert.deepEqual([tasks[0].name, tasks[0].title, tasks[0].description, tasks[0].message, tasks[0].prompt, tasks[0].maxRuns], ["n", "t", "d x", "m", "p", 3]);
	assert.throws(() => updateScheduledTask(tasks, "task_a", { maxRuns: 0 }, NOW), /maxRuns must be a positive integer/);
});

test("changing cwd resets change-detection state; setting the same cwd does not", () => {
	const tasks = [makeShell({ cwd: "/a", wakeOn: "change" })];
	tasks[0].lastResultFingerprint = "f".repeat(64);
	tasks[0].wakeOnChangeKey = "k";
	updateScheduledTask(tasks, "task_s", { cwd: "/a" }, NOW);
	assert.equal(tasks[0].lastResultFingerprint, "f".repeat(64));
	const revision = tasks[0].executionRevision;
	updateScheduledTask(tasks, "task_s", { cwd: "/b" }, NOW);
	assert.equal(tasks[0].cwd, "/b");
	assert.equal(tasks[0].lastResultFingerprint, undefined);
	assert.equal(tasks[0].wakeOnChangeKey, undefined);
	assert.ok(tasks[0].wakeOnChangeRevision);
	assert.notEqual(tasks[0].executionRevision, revision);
});

test("sessionFile can be re-pointed or detached with null", () => {
	const tasks = [make({ sessionFile: "/s1" })];
	updateScheduledTask(tasks, "task_a", { sessionFile: "/s2" }, NOW);
	assert.equal(tasks[0].sessionFile, "/s2");
	updateScheduledTask(tasks, "task_a", { sessionFile: null }, NOW);
	assert.equal("sessionFile" in tasks[0], false);
});

test("shell prompt updates: blank clears, wakeOn validation, entering 'change' resets fingerprints, stopOn resets stopReason", () => {
	const tasks = [makeShell({ followUpPrompt: "f", successPrompt: "s", failurePrompt: "x", timeoutMs: 1000 })];
	updateScheduledTask(tasks, "task_s", { followUpPrompt: "  ", successPrompt: " ok ", failurePrompt: "", timeoutMs: 2000 }, NOW);
	assert.equal(tasks[0].followUpPrompt, undefined);
	assert.equal(tasks[0].successPrompt, "ok");
	assert.equal(tasks[0].failurePrompt, undefined);
	assert.equal(tasks[0].timeoutMs, 2000);
	assert.throws(() => updateScheduledTask(tasks, "task_s", { timeoutMs: -1 }, NOW), /timeoutMs must be a positive number/);
	assert.throws(() => updateScheduledTask(tasks, "task_s", { wakeOn: "bogus" }, NOW), /Invalid wakeOn value/);

	tasks[0].lastResultFingerprint = "f".repeat(64);
	tasks[0].wakeOnChangeKey = "k";
	updateScheduledTask(tasks, "task_s", { wakeOn: "change" }, NOW);
	assert.equal(tasks[0].wakeOn, "change");
	assert.equal(tasks[0].lastResultFingerprint, undefined);
	assert.equal(tasks[0].wakeOnChangeKey, undefined);
	const revision = tasks[0].wakeOnChangeRevision;
	updateScheduledTask(tasks, "task_s", { wakeOn: "change" }, NOW);
	assert.equal(tasks[0].wakeOnChangeRevision, revision, "staying on change must not reset the baseline");

	tasks[0].stopReason = "old";
	updateScheduledTask(tasks, "task_s", { stopOn: "failure" }, NOW);
	assert.equal(tasks[0].stopOn, "failure");
	assert.equal(tasks[0].stopReason, undefined);
	assert.throws(() => updateScheduledTask(tasks, "task_s", { stopOn: "bogus" }, NOW), /Invalid stopOn value/);
});

test("command updates reset change detection only when the command text changes", () => {
	const tasks = [makeShell({ wakeOn: "change" })];
	tasks[0].lastResultFingerprint = "f".repeat(64);
	updateScheduledTask(tasks, "task_s", { command: "  echo hi " }, NOW);
	assert.equal(tasks[0].lastResultFingerprint, "f".repeat(64));
	updateScheduledTask(tasks, "task_s", { command: "echo bye" }, NOW);
	assert.equal(tasks[0].command, "echo bye");
	assert.equal(tasks[0].lastResultFingerprint, undefined);
});

test("triggerTurn update is coerced to a boolean", () => {
	const tasks = [createScheduledTask({ action: "message", whenText: "5m", message: "m" }, NOW, () => "task_m")];
	updateScheduledTask(tasks, "task_m", { triggerTurn: 1 }, NOW);
	assert.equal(tasks[0].triggerTurn, true);
});

test("a schedule update recomputes next run, drops a stale interval and keeps a disabled task without next run", () => {
	const tasks = [make({ type: "interval", whenText: "5m" })];
	updateScheduledTask(tasks, "task_a", { type: "once", schedule: "30m" }, NOW);
	assert.equal(tasks[0].type, "once");
	assert.equal("intervalMs" in tasks[0], false);
	assert.equal(tasks[0].nextRun, new Date(NOW.getTime() + 30 * MINUTE).toISOString());
	updateScheduledTask(tasks, "task_a", { enabled: false, when: "45m" }, NOW);
	assert.equal(tasks[0].nextRun, undefined);
	assert.equal(tasks[0].dueAt, new Date(NOW.getTime() + 45 * MINUTE).toISOString());
	assert.equal(tasks[0].whenText, "45m");
});

test("an update that leaves an enabled pending task without a next run restores one", () => {
	const tasks = [make()];
	tasks[0].nextRun = undefined;
	updateScheduledTask(tasks, "task_a", { name: "x" }, NOW);
	assert.equal(tasks[0].nextRun, new Date(NOW.getTime() + 10 * MINUTE).toISOString());
});

// ---------------------------------------------------------------------------
// Run lifecycle
// ---------------------------------------------------------------------------

test("markScheduledTaskRunning is a no-op for disabled, terminal and expired tasks", () => {
	const disabled = [make({ enabled: false })];
	assert.equal(markScheduledTaskRunning(disabled, "task_a", NOW).status, "pending");
	const done = [make()];
	done[0].status = "fired";
	assert.equal(markScheduledTaskRunning(done, "task_a", NOW).status, "fired");
	const expired = [make({ expiresIn: "1m" })];
	assert.equal(markScheduledTaskRunning(expired, "task_a", new Date(NOW.getTime() + 2 * MINUTE)).status, "pending");
});

test("markScheduledTaskRunning generates an attempt id when no owner is supplied and records the owner's otherwise", () => {
	const plain = [make()];
	markScheduledTaskRunning(plain, "task_a", NOW);
	assert.ok(plain[0].runAttemptId);
	assert.equal(plain[0].runOwner, undefined);
	const owned = [make()];
	markScheduledTaskRunning(owned, "task_a", NOW, { runOwner: { attemptId: "att", sessionFile: "/s" } });
	assert.equal(owned[0].runAttemptId, "att");
	assert.deepEqual(owned[0].runOwner, { attemptId: "att", sessionFile: "/s", startedAt: NOW.toISOString(), executionRevision: null });
});

test("markScheduledTaskFired completes a task as a success regardless of the shell exit code", () => {
	const tasks = [makeShell()];
	markScheduledTaskRunning(tasks, "task_s", NOW);
	markScheduledTaskFired(tasks, "task_s", new Date(NOW.getTime() + 1000), { code: 7 });
	assert.equal(tasks[0].status, "fired");
	assert.equal(tasks[0].lastStatus, "success");
	assert.equal(tasks[0].history[0].outcome.status, "success");
});

test("markScheduledTaskFailed on a one-shot marks it failed and records the error message", () => {
	const tasks = [make()];
	markScheduledTaskRunning(tasks, "task_a", NOW);
	markScheduledTaskFailed(tasks, "task_a", new Date(NOW.getTime() + 1000), "plain string error");
	assert.equal(tasks[0].status, "failed");
	assert.equal(tasks[0].lastError, "plain string error");
	assert.equal(tasks[0].failedAt, new Date(NOW.getTime() + 1000).toISOString());
	assert.equal(tasks[0].history[0].wakeReason, "execution-error");
	const second = [make({}, "task_b")];
	markScheduledTaskRunning(second, "task_b", NOW);
	markScheduledTaskFailed(second, "task_b", NOW, new Error("boom"));
	assert.equal(second[0].lastError, "boom");
});

test("a failed recurring task is rescheduled; a run that fails after the schedule broke ends the task", () => {
	const tasks = [make({ type: "interval", whenText: "5m" })];
	markScheduledTaskRunning(tasks, "task_a", NOW);
	markScheduledTaskFailed(tasks, "task_a", NOW, "oops");
	assert.equal(tasks[0].status, "pending");
	assert.equal(tasks[0].enabled, true);
	assert.equal(tasks[0].nextRun, new Date(NOW.getTime() + 5 * MINUTE).toISOString());

	const broken = [make({ type: "interval", whenText: "5m" })];
	markScheduledTaskRunning(broken, "task_a", NOW);
	broken[0].schedule = "garbage";
	markScheduledTaskFailed(broken, "task_a", NOW, "oops");
	assert.equal(broken[0].status, "failed");
	assert.equal(broken[0].enabled, false);
	assert.equal(broken[0].nextRun, undefined);

	const brokenOk = [make({ type: "interval", whenText: "5m" })];
	markScheduledTaskRunning(brokenOk, "task_a", NOW);
	brokenOk[0].schedule = "garbage";
	markScheduledTaskCompleted(brokenOk, "task_a", NOW, undefined);
	assert.equal(brokenOk[0].status, "fired");
	assert.equal(brokenOk[0].enabled, false);
});

test("backoff growth is capped at its maximum and the next run uses the grown interval", () => {
	const tasks = [make({ type: "interval", whenText: "10m", backoff: { factor: 3, maxInterval: "20m" } })];
	markScheduledTaskRunning(tasks, "task_a", NOW);
	markScheduledTaskFailed(tasks, "task_a", NOW, "x");
	assert.equal(tasks[0].backoff.currentIntervalMs, 20 * MINUTE);
	assert.equal(tasks[0].nextRun, new Date(NOW.getTime() + 20 * MINUTE).toISOString());
	assert.equal(tasks[0].dueAt, tasks[0].nextRun);
});

test("a backoff state that would overflow the timer range ends the task instead of scheduling garbage", () => {
	const tasks = [make({ type: "interval", whenText: "10m", backoff: { factor: 2, maxInterval: "1h" } })];
	markScheduledTaskRunning(tasks, "task_a", NOW);
	tasks[0].backoff.maxIntervalMs = Number.POSITIVE_INFINITY;
	tasks[0].backoff.currentIntervalMs = Number.MAX_VALUE;
	markScheduledTaskCompleted(tasks, "task_a", NOW, undefined);
	assert.equal(tasks[0].enabled, false);
	assert.equal(tasks[0].status, "fired");
});

test("completion after the task's expiry expires it instead of rescheduling", () => {
	const tasks = [make({ type: "interval", whenText: "5m", expiresIn: "10m" })];
	markScheduledTaskRunning(tasks, "task_a", NOW);
	markScheduledTaskCompleted(tasks, "task_a", new Date(NOW.getTime() + 11 * MINUTE), undefined);
	assert.equal(tasks[0].status, "expired");
	assert.equal(tasks[0].enabled, false);
	assert.equal(tasks[0].nextRun, undefined);
});

test("reaching maxRuns ends a recurring task as fired; a disabled-during-run task stays pending and disabled", () => {
	const limited = [make({ type: "interval", whenText: "5m", maxRuns: 1 })];
	markScheduledTaskRunning(limited, "task_a", NOW);
	markScheduledTaskCompleted(limited, "task_a", NOW, undefined);
	assert.equal(limited[0].status, "fired");
	assert.equal(limited[0].enabled, false);

	const paused = [make({ type: "interval", whenText: "5m" })];
	markScheduledTaskRunning(paused, "task_a", NOW);
	paused[0].enabled = false;
	markScheduledTaskCompleted(paused, "task_a", NOW, undefined);
	assert.equal(paused[0].status, "pending");
	assert.equal(paused[0].enabled, false);
	assert.equal(paused[0].nextRun, undefined);
});

test("shell stopOn ends the task only when the matching outcome happens, and not for a superseded run", () => {
	const onSuccess = [makeShell({ type: "interval", whenText: "5m", stopOn: "success" })];
	markScheduledTaskRunning(onSuccess, "task_s", NOW);
	markScheduledTaskCompleted(onSuccess, "task_s", NOW, { code: 0 });
	assert.equal(onSuccess[0].status, "fired");
	assert.match(onSuccess[0].stopReason, /stopOn=success matched the successful shell result/);

	const onFailure = [makeShell({ type: "interval", whenText: "5m", stopOn: "failure" })];
	markScheduledTaskRunning(onFailure, "task_s", NOW);
	markScheduledTaskCompleted(onFailure, "task_s", NOW, { code: 1 });
	assert.equal(onFailure[0].status, "failed");
	assert.match(onFailure[0].stopReason, /stopOn=failure matched the failed shell result/);
	assert.equal(onFailure[0].failedAt, NOW.toISOString());

	const mismatch = [makeShell({ type: "interval", whenText: "5m", stopOn: "failure" })];
	markScheduledTaskRunning(mismatch, "task_s", NOW);
	markScheduledTaskCompleted(mismatch, "task_s", NOW, { code: 0 });
	assert.equal(mismatch[0].status, "pending");
	assert.equal(mismatch[0].enabled, true);

	const superseded = [makeShell({ type: "interval", whenText: "5m", stopOn: "failure" })];
	markScheduledTaskRunning(superseded, "task_s", NOW);
	markScheduledTaskFailed(superseded, "task_s", NOW, "x", { superseded: true });
	assert.equal(superseded[0].status, "pending");
	assert.equal(superseded[0].stopReason, undefined);
});

test("a killed shell command counts as a failure even with exit code 0; explicit ok overrides the exit code", () => {
	const tasks = [makeShell({ type: "interval", whenText: "5m", stopOn: "failure" })];
	markScheduledTaskRunning(tasks, "task_s", NOW);
	markScheduledTaskCompleted(tasks, "task_s", NOW, { code: 0, killed: true });
	assert.equal(tasks[0].lastStatus, "error");
	assert.equal(tasks[0].status, "failed");

	const overridden = [makeShell({ type: "interval", whenText: "5m" })];
	markScheduledTaskRunning(overridden, "task_s", NOW);
	markScheduledTaskCompleted(overridden, "task_s", NOW, { code: 1 }, { ok: true });
	assert.equal(overridden[0].lastStatus, "success");
	markScheduledTaskRunning(overridden, "task_s", NOW);
	markScheduledTaskCompleted(overridden, "task_s", NOW, { code: 0 }, { ok: false });
	assert.equal(overridden[0].lastStatus, "error");
});

test("a shell result carrying an explicit ok flag is trusted over the exit code and a missing code counts as success", () => {
	const tasks = [makeShell({ wakeOn: "failure" })];
	assert.equal(shouldWakeForShellResult(tasks[0], { ok: false, code: 0 }), true);
	assert.equal(shouldWakeForShellResult(tasks[0], { ok: true, code: 1 }), false);
	assert.equal(shouldWakeForShellResult(tasks[0], {}), false);
	assert.equal(shouldWakeForShellResult(tasks[0], undefined), false);
	assert.equal(shouldWakeForShellResult(tasks[0], { code: 0, killed: true }), true);
});

test("wake options and wake disposition passed at completion are recorded in the run history", () => {
	const tasks = [make()];
	markScheduledTaskRunning(tasks, "task_a", NOW);
	markScheduledTaskCompleted(tasks, "task_a", NOW, { text: "done" }, { wakeReason: "completed", wakeDisposition: "delivered" });
	assert.equal(tasks[0].history[0].wakeReason, "completed");
	assert.equal(tasks[0].history[0].wakeDisposition, "delivered");
	assert.deepEqual(tasks[0].result, { text: "done", wakeReason: "completed", wakeDisposition: "delivered" });
});

test("completing a run for a task cancelled mid-run records a cancelled attempt without changing the status", () => {
	const tasks = [make()];
	markScheduledTaskRunning(tasks, "task_a", NOW, { runOwner: { attemptId: "att" } });
	tasks[0].status = "cancelled";
	markScheduledTaskCompleted(tasks, "task_a", NOW, { ok: true });
	assert.equal(tasks[0].status, "cancelled");
	assert.equal(tasks[0].history[0].outcome.status, "cancelled");
	assert.equal(tasks[0].runOwner, undefined);
	assert.equal(tasks[0].runAttemptId, undefined);
	assert.equal(tasks[0].runCount, 0);

	const failed = [make()];
	markScheduledTaskRunning(failed, "task_a", NOW);
	failed[0].status = "cancelled";
	markScheduledTaskFailed(failed, "task_a", NOW, new Error("late"));
	assert.equal(failed[0].history[0].outcome.status, "cancelled");
	assert.equal(failed[0].history[0].outcome.error, "late");
	markScheduledTaskRunning(failed, "task_a", NOW);
	failed[0].status = "cancelled";
	failed[0].startedAt = NOW.toISOString();
	failed[0].runAttemptId = "other";
	markScheduledTaskFailed(failed, "task_a", NOW, "string failure");
	assert.equal(failed[0].history.at(-1).outcome.error, "string failure");
});

test("an attempt is recorded in history only once even if completion is reported twice", () => {
	const tasks = [make({ type: "interval", whenText: "5m" })];
	markScheduledTaskRunning(tasks, "task_a", NOW, { runOwner: { attemptId: "same" } });
	const snapshot = { ...tasks[0], runOwner: { ...tasks[0].runOwner } };
	markScheduledTaskCompleted(tasks, "task_a", NOW, undefined);
	Object.assign(tasks[0], { startedAt: snapshot.startedAt, runAttemptId: "same" });
	markScheduledTaskCompleted(tasks, "task_a", NOW, undefined);
	assert.equal(tasks[0].history.length, 1);
	assert.equal(tasks[0].runCount, 2);
});

test("a legacy running task without an attempt id is recorded under a derived legacy id", () => {
	const tasks = [make()];
	tasks[0].status = "running";
	tasks[0].startedAt = NOW.toISOString();
	markScheduledTaskCompleted(tasks, "task_a", new Date(NOW.getTime() + 500), undefined);
	assert.equal(tasks[0].history[0].attemptId, `legacy-${NOW.toISOString()}`);
	assert.equal(tasks[0].history[0].durationMs, 500);
	const never = [make()];
	markScheduledTaskCompleted(never, "task_a", NOW, undefined);
	assert.equal(never[0].history, undefined, "a run that never started has no history entry");
});

// ---------------------------------------------------------------------------
// Interrupted-run recovery
// ---------------------------------------------------------------------------

test("recovery leaves attempts alone while their owner is still active", () => {
	const tasks = [make()];
	markScheduledTaskRunning(tasks, "task_a", NOW, { runOwner: { attemptId: "att", pid: 1 } });
	assert.deepEqual(recoverInterruptedTasks(tasks, NOW, { isOwnerActive: (owner) => owner.pid === 1 }), []);
	assert.equal(tasks[0].status, "running");
	assert.equal(recoverInterruptedTasks(tasks, NOW).length, 1);
});

test("recovering a disabled running task keeps it disabled, pending, and records an interrupted attempt", () => {
	const tasks = [make({ type: "interval", whenText: "5m" })];
	markScheduledTaskRunning(tasks, "task_a", NOW, { runOwner: { attemptId: "att", sessionFile: "/s" } });
	tasks[0].enabled = false;
	recoverInterruptedTasks(tasks, new Date(NOW.getTime() + 1000));
	assert.equal(tasks[0].status, "pending");
	assert.equal(tasks[0].enabled, false);
	assert.equal(tasks[0].lastStatus, "error");
	assert.match(tasks[0].lastError, /interrupted before completion/);
	assert.equal(tasks[0].history[0].outcome.status, "interrupted");
	assert.equal(tasks[0].history[0].ownerSessionFile, "/s");
	assert.equal(tasks[0].runOwner, undefined);
});

test("recovering a cancelled task with a leftover claim records a cancelled attempt and keeps it cancelled", () => {
	const tasks = [make()];
	markScheduledTaskRunning(tasks, "task_a", NOW, { runOwner: { attemptId: "att" } });
	tasks[0].status = "cancelled";
	tasks[0].enabled = false;
	assert.equal(recoverInterruptedTasks(tasks, NOW).length, 1);
	assert.equal(tasks[0].status, "cancelled");
	assert.equal(tasks[0].history[0].outcome.status, "cancelled");
	assert.equal(tasks[0].runOwner, undefined);
});

test("recovery closes a stop-requested attempt as cancelled and returns the task to pending", () => {
	const tasks = [makeShell({ type: "interval", whenText: "5m" })];
	markScheduledTaskRunning(tasks, "task_s", NOW, { runOwner: { attemptId: "att" } });
	tasks[0].runOwner.stopRequested = true;
	tasks[0].lastStatus = "running";
	recoverInterruptedTasks(tasks, NOW);
	assert.equal(tasks[0].status, "pending");
	assert.equal(tasks[0].lastStatus, undefined);
	assert.equal(tasks[0].history[0].outcome.status, "cancelled");
	assert.equal(tasks[0].runCount, 0);
});

test("completing a stop-requested attempt discards its result and records it as cancelled", () => {
	const tasks = [makeShell({ type: "interval", whenText: "5m" })];
	markScheduledTaskRunning(tasks, "task_s", NOW, { runOwner: { attemptId: "att" } });
	tasks[0].runOwner.stopRequested = true;
	markScheduledTaskCompleted(tasks, "task_s", NOW, { code: 0, killed: true });
	assert.equal(tasks[0].status, "pending");
	assert.equal(tasks[0].runCount, 0);
	assert.equal(tasks[0].history[0].outcome.status, "cancelled");
	assert.equal(tasks[0].history[0].outcome.killed, true);
	markScheduledTaskRunning(tasks, "task_s", NOW, { runOwner: { attemptId: "att2" } });
	tasks[0].runOwner.stopRequested = true;
	markScheduledTaskFailed(tasks, "task_s", NOW, "x");
	assert.equal(tasks[0].history.at(-1).outcome.status, "cancelled");
});

test("an interrupted one-shot shell run owned by a session leaves a pending wake notice; others do not", () => {
	const owned = [makeShell()];
	markScheduledTaskRunning(owned, "task_s", NOW, { runOwner: { attemptId: "att", sessionFile: "/s.jsonl" } });
	recoverInterruptedTasks(owned, NOW);
	assert.equal(owned[0].status, "failed");
	assert.equal(owned[0].result.wakeDisposition, "pending");
	assert.equal(owned[0].history[0].wakeDisposition, "pending");

	const unowned = [makeShell({}, "task_u")];
	markScheduledTaskRunning(unowned, "task_u", NOW, { runOwner: { attemptId: "att" } });
	recoverInterruptedTasks(unowned, NOW);
	assert.equal(unowned[0].result.wakeDisposition, "not-requested");
});

test("an interrupted run whose command was edited meanwhile is marked superseded and does not trip stopOn", () => {
	const tasks = [makeShell({ type: "interval", whenText: "5m", stopOn: "failure" })];
	markScheduledTaskRunning(tasks, "task_s", NOW, { runOwner: { attemptId: "att", sessionFile: "/s" } });
	updateScheduledTask(tasks, "task_s", { command: "echo changed" }, NOW);
	recoverInterruptedTasks(tasks, NOW);
	assert.equal(tasks[0].result.superseded, true);
	assert.equal(tasks[0].status, "pending");
	assert.equal(tasks[0].stopReason, undefined);
});

test("hasUnfinishedAttempt covers running, stop-requested and cancelled-with-claim tasks only", () => {
	assert.equal(core.hasUnfinishedAttempt({ status: "running" }), true);
	assert.equal(core.hasUnfinishedAttempt({ status: "pending", runOwner: { stopRequested: true } }), true);
	assert.equal(core.hasUnfinishedAttempt({ status: "cancelled", runOwner: { attemptId: "a" } }), true);
	assert.equal(core.hasUnfinishedAttempt({ status: "cancelled" }), false);
	assert.equal(core.hasUnfinishedAttempt({ status: "pending" }), false);
});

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
