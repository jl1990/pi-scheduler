"use strict";

process.env.TZ = "America/New_York";

const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../extensions/scheduler/scheduler-core.cjs");

const {
	DAY,
	HOUR,
	canClaimTask,
	dueTasks,
	expireOverdueTasks,
	parseCatchUpOptions,
	pendingTasks,
	selectCatchUpCronTasks,
	taskMatchesScope,
} = core;

const { NOW } = require("./helpers/core-fixtures.cjs");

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
