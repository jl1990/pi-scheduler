"use strict";

process.env.TZ = "America/New_York";

const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../extensions/scheduler/scheduler-core.cjs");

const {
	DAY,
	HOUR,
	MINUTE,
	createScheduledTask,
	normalizeBackoff,
	normalizeScope,
	normalizeStopOn,
	normalizeWakeOn,
	parseDurationMs,
	parseWhen,
	splitScheduleCommand,
	validateTaskSchedule,
} = core;

const { NOW, make, makeShell } = require("./helpers/core-fixtures.cjs");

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
