"use strict";

process.env.TZ = "America/New_York";

const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../extensions/scheduler/scheduler-core.cjs");

const {
	HOUR,
	MINUTE,
	createScheduledTask,
	normalizeTask,
	sanitizeTasks,
	taskSummary,
} = core;

const { NOW, make, makeShell } = require("./helpers/core-fixtures.cjs");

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
