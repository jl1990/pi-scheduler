const { asDate } = require("./time.cjs");
const { compactSpaces } = require("./text.cjs");
const {
	VALID_STATUSES,
	VALID_LAST_STATUSES,
	VALID_SCOPES,
	MAX_TIMEOUT_MS,
	normalizeAction,
	normalizeType,
	normalizeWakeOn,
	normalizeStopOn,
	normalizeMaxRuns,
	normalizeBackoff,
	validateTaskSchedule,
} = require("./task-validation.cjs");
const { hasValidCron } = require("./cron.cjs");
const { normalizeRunHistory } = require("./run-history.cjs");
const { hasShellFollowUpPrompt } = require("./shell-policy.cjs");
const { isTerminal } = require("./task-selection.cjs");

function normalizeTask(task, nowValue = new Date()) {
	if (!task || typeof task !== "object") return undefined;
	if (typeof task.id !== "string") return undefined;
	let action;
	try {
		action = normalizeAction(task.action);
	} catch {
		return undefined;
	}

	const status = VALID_STATUSES.has(task.status) ? task.status : "pending";
	let type;
	try {
		type = normalizeType(task.type);
	} catch {
		type = "once";
	}

	const schedule = compactSpaces(task.schedule ?? task.whenText ?? task.when ?? task.due ?? task.dueAt ?? "");
	if (!schedule) return undefined;

	const migrated = { ...task, action, type, schedule, status };
	const history = normalizeRunHistory(task.history);
	if (history?.length) migrated.history = history;
	else delete migrated.history;
	migrated.enabled = task.enabled === undefined ? !isTerminal(migrated) : Boolean(task.enabled);
	migrated.runCount = Number.isInteger(task.runCount) && task.runCount >= 0 ? task.runCount : 0;
	migrated.scope = VALID_SCOPES.has(task.scope) ? task.scope : task.sessionFile ? "session" : task.cwd ? "cwd" : "global";
	migrated.whenText = compactSpaces(task.whenText ?? task.when ?? schedule);
	migrated.createdAt = Number.isNaN(Date.parse(task.createdAt)) ? asDate(nowValue).toISOString() : task.createdAt;
	if (task.expiresAt !== undefined) {
		const expiry = Date.parse(task.expiresAt);
		if (!Number.isFinite(expiry)) {
			migrated.enabled = false;
			migrated.status = "failed";
			migrated.lastStatus = "error";
			migrated.lastError = "Invalid persisted expiresAt";
			delete migrated.expiresAt;
			delete migrated.nextRun;
		} else migrated.expiresAt = new Date(expiry).toISOString();
	}
	if (task.maxRuns !== undefined) {
		try {
			migrated.maxRuns = normalizeMaxRuns(task.maxRuns);
		} catch (error) {
			delete migrated.maxRuns;
			migrated.enabled = false;
			migrated.status = "failed";
			migrated.lastStatus = "error";
			migrated.lastError = `Invalid persisted maxRuns: ${error.message}`;
			delete migrated.nextRun;
		}
		// 0.11.1 could enable a task again without a higher limit.
		if (migrated.enabled && status === "pending" && migrated.runCount >= migrated.maxRuns) {
			migrated.enabled = false;
			migrated.status = task.lastStatus === "error" ? "failed" : "fired";
		}
	}
	if (typeof task.scopeCwd !== "string") delete migrated.scopeCwd;
	if (task.timeoutMs > MAX_TIMEOUT_MS) migrated.timeoutMs = MAX_TIMEOUT_MS;
	if (task.lastStatus !== undefined && !VALID_LAST_STATUSES.has(task.lastStatus)) delete migrated.lastStatus;

	try {
		const validated = validateTaskSchedule(type, schedule, nowValue);
		if (validated.intervalMs !== undefined) migrated.intervalMs = validated.intervalMs;
		if (type === "interval" && task.backoff !== undefined) {
			try {
				migrated.backoff = normalizeBackoff(task.backoff, validated.intervalMs, nowValue);
			} catch (error) {
				delete migrated.backoff;
				migrated.enabled = false;
				migrated.status = "failed";
				migrated.lastStatus = "error";
				migrated.lastError = error.message;
				migrated.nextRun = undefined;
			}
		} else if (type !== "interval") delete migrated.backoff;
		if (!task.nextRun && !task.dueAt) {
			migrated.nextRun = migrated.enabled ? validated.nextRun : undefined;
			migrated.dueAt = validated.dueAt;
		}
	} catch {
		// Legacy one-shot absolute dueAt values may be in the past, and a cron
		// expression may have no occurrence after its last one. Keep them for
		// display/missed-run handling instead of dropping the task.
		if (type === "interval" || (type === "cron" && !hasValidCron(schedule, asDate(nowValue))) || Number.isNaN(Date.parse(task.dueAt ?? task.nextRun))) return undefined;
	}

	const preservedNext = task.nextRun ?? task.dueAt;
	if (preservedNext && !Number.isNaN(Date.parse(preservedNext))) {
		migrated.dueAt = new Date(preservedNext).toISOString();
		migrated.nextRun = migrated.enabled && !isTerminal(migrated) ? migrated.dueAt : undefined;
	}

	if (action === "shell") {
		const hasShellPrompt = hasShellFollowUpPrompt(task);
		try {
			migrated.wakeOn = normalizeWakeOn(task.wakeOn, hasShellPrompt);
		} catch {
			migrated.wakeOn = hasShellPrompt ? "always" : "never";
		}
		if (typeof migrated.lastResultFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(migrated.lastResultFingerprint)) {
			delete migrated.lastResultFingerprint;
		}
		if (typeof migrated.wakeOnChangeKey !== "string") delete migrated.wakeOnChangeKey;
		if (typeof migrated.wakeOnChangeRevision !== "string") delete migrated.wakeOnChangeRevision;
		try {
			migrated.stopOn = normalizeStopOn(task.stopOn);
		} catch (error) {
			migrated.stopOn = "never";
			migrated.enabled = false;
			migrated.status = "failed";
			migrated.nextRun = undefined;
			migrated.lastStatus = "error";
			migrated.lastError = error.message;
		}
		if (typeof task.quiet === "boolean") migrated.quiet = task.quiet;
		else delete migrated.quiet;
	} else {
		delete migrated.stopOn;
		delete migrated.quiet;
	}

	return migrated;
}

function sanitizeTasks(value, nowValue = new Date()) {
	if (!Array.isArray(value)) return [];
	return value.map((task) => normalizeTask(task, nowValue)).filter(Boolean);
}

module.exports = { normalizeTask, sanitizeTasks };
