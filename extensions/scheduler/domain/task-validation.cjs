const { asDate } = require("./time.cjs");
const { compactSpaces } = require("./text.cjs");
const { parseDurationMs, parseWhen } = require("./schedule-parser.cjs");
const { nextCronRun } = require("./cron.cjs");

const VALID_ACTIONS = new Set(["notify", "prompt", "shell", "message"]);
const PAYLOAD_FIELDS = { notify: "message", prompt: "prompt", shell: "command", message: "message" };
const VALID_TYPES = new Set(["once", "interval", "cron"]);
const VALID_STATUSES = new Set(["pending", "running", "fired", "cancelled", "failed", "expired"]);
const VALID_LAST_STATUSES = new Set(["success", "error", "running"]);
const VALID_SCOPES = new Set(["session", "cwd", "global"]);
const VALID_WAKE_ON = new Set(["always", "failure", "success", "never", "change"]);
const VALID_STOP_ON = new Set(["success", "failure", "never"]);

const MAX_TIMEOUT_MS = 2_147_483_647; // A longer Node timer fires at once.

function normalizeAction(action) {
	const value = compactSpaces(action || "notify").toLowerCase();
	if (!VALID_ACTIONS.has(value)) throw new Error(`Invalid scheduled action: ${value}`);
	return value;
}

function normalizeType(type) {
	const value = compactSpaces(type || "once").toLowerCase();
	if (!VALID_TYPES.has(value)) throw new Error(`Invalid schedule type: ${value}`);
	return value;
}

function normalizeScope(scope) {
	const value = compactSpaces(scope || "session").toLowerCase();
	if (!VALID_SCOPES.has(value)) throw new Error(`Invalid scheduled task scope: ${value}`);
	return value;
}

function normalizeWakeOn(wakeOn, hasPrompt = false) {
	const value = compactSpaces(wakeOn || (hasPrompt ? "always" : "never")).toLowerCase();
	if (!VALID_WAKE_ON.has(value)) throw new Error(`Invalid wakeOn value: ${value}`);
	return value;
}

function normalizeStopOn(stopOn) {
	const value = compactSpaces(stopOn || "never").toLowerCase();
	if (!VALID_STOP_ON.has(value)) throw new Error(`Invalid stopOn value: ${value}`);
	return value;
}

function normalizeMaxRuns(value) {
	if (value === undefined || value === null || value === "") return undefined;
	const n = Number(value);
	if (!Number.isInteger(n) || n <= 0) throw new Error("maxRuns must be a positive integer");
	return n;
}

function validateTimeoutMs(value) {
	if (value === undefined || value === null) return undefined;
	const n = Number(value);
	if (!Number.isFinite(n) || n <= 0) throw new Error("timeoutMs must be a positive number");
	if (n > MAX_TIMEOUT_MS) throw new Error(`timeoutMs must be at most ${MAX_TIMEOUT_MS} (about 24 days)`);
	return Math.round(n);
}

function normalizeBackoff(value, baseIntervalMs, nowValue = new Date()) {
	if (value === undefined || value === null) return undefined;
	if (!Number.isFinite(baseIntervalMs) || baseIntervalMs <= 0) throw new Error("backoff requires an interval schedule");
	if (!value || typeof value !== "object") throw new Error("backoff must be an object");
	const factor = Number(value.factor);
	if (!Number.isFinite(factor) || factor <= 1) throw new Error("backoff.factor must be a finite number greater than 1");
	const maxIntervalMs = typeof value.maxInterval === "string" ? parseDurationMs(value.maxInterval) : Number(value.maxIntervalMs ?? value.maxInterval);
	if (!Number.isSafeInteger(maxIntervalMs) || maxIntervalMs < baseIntervalMs) throw new Error("backoff.maxInterval must be at least the base interval");
	if (!Number.isFinite(new Date(asDate(nowValue).getTime() + maxIntervalMs).getTime())) throw new Error("backoff maxInterval exceeds the supported date range");
	const current = value.currentIntervalMs === undefined ? baseIntervalMs : Number(value.currentIntervalMs);
	if (!Number.isSafeInteger(current) || current < baseIntervalMs || current > maxIntervalMs) throw new Error("backoff current interval is invalid");
	return { factor, maxIntervalMs, currentIntervalMs: current };
}

function expiryAtFromInput(value, nowValue = new Date()) {
	const duration = typeof value === "string" ? parseDurationMs(value) : null;
	const deadline = asDate(nowValue).getTime() + duration;
	if (!Number.isSafeInteger(duration) || duration <= 0 || !Number.isFinite(new Date(deadline).getTime())) {
		throw new Error("expiresIn must be a positive duration within the supported date range");
	}
	return new Date(deadline).toISOString();
}

function validateTaskSchedule(typeValue, scheduleValue, nowValue = new Date()) {
	const now = asDate(nowValue);
	const type = normalizeType(typeValue);
	const schedule = compactSpaces(scheduleValue);
	if (!schedule) throw new Error("schedule is required");

	const assertInRange = (ms) => {
		if (!Number.isFinite(new Date(ms).getTime())) throw new Error(`Schedule is outside the supported date range: ${schedule}`);
	};

	if (type === "once") {
		const parsed = parseWhen(schedule, now);
		assertInRange(parsed.dueAtMs);
		const nextRun = new Date(parsed.dueAtMs).toISOString();
		return { type, schedule, nextRun, dueAt: nextRun, dueAtMs: parsed.dueAtMs, scheduleKind: parsed.kind };
	}

	if (type === "interval") {
		const intervalMs = parseDurationMs(schedule);
		if (!intervalMs) throw new Error(`Invalid interval schedule: ${schedule}`);
		assertInRange(now.getTime() + intervalMs);
		const nextRun = new Date(now.getTime() + intervalMs).toISOString();
		return { type, schedule, intervalMs, nextRun, dueAt: nextRun };
	}

	try {
		const next = nextCronRun(schedule, now);
		if (!next) throw new Error("No next run could be computed");
		return { type, schedule, nextRun: next.toISOString(), dueAt: next.toISOString() };
	} catch (error) {
		throw new Error(`Invalid cron schedule: ${schedule}${error instanceof Error ? ` (${error.message})` : ""}`);
	}
}

function validateQuiet(value) {
	if (value != null && typeof value !== "boolean") throw new Error(`quiet must be true, false or null; got ${JSON.stringify(value)}`);
}

function validateShellOptions(input, action) {
	if (input.stopOn !== undefined && action !== "shell") throw new Error("stopOn is only supported for shell scheduled tasks");
	validateQuiet(input.quiet);
	// null means "no override", which every action already has.
	if (input.quiet != null && action !== "shell") throw new Error("quiet is only supported for shell scheduled tasks");
}

module.exports = {
	VALID_ACTIONS,
	PAYLOAD_FIELDS,
	VALID_TYPES,
	VALID_STATUSES,
	VALID_LAST_STATUSES,
	VALID_SCOPES,
	VALID_WAKE_ON,
	VALID_STOP_ON,
	MAX_TIMEOUT_MS,
	normalizeAction,
	normalizeType,
	normalizeScope,
	normalizeWakeOn,
	normalizeStopOn,
	normalizeMaxRuns,
	validateTimeoutMs,
	normalizeBackoff,
	expiryAtFromInput,
	validateTaskSchedule,
	validateShellOptions,
};
