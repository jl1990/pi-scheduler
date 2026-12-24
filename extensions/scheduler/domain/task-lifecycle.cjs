const { randomUUID } = require("node:crypto");
const { asDate } = require("./time.cjs");
const { normalizeStopOn, validateTaskSchedule } = require("./task-validation.cjs");
const { runAttemptId, appendRunHistory } = require("./run-history.cjs");
const { shellResultOk } = require("./shell-policy.cjs");
const { isTerminal, canClaimTask, requireTask } = require("./task-selection.cjs");

function markScheduledTaskRunning(tasks, idOrPrefix, nowValue = new Date(), options = {}) {
	const now = asDate(nowValue);
	const task = requireTask(tasks, idOrPrefix);
	if (task.enabled === false || isTerminal(task) || !canClaimTask(task, now)) return task;
	task.status = "running";
	task.lastStatus = "running";
	task.startedAt = now.toISOString();
	// finishTaskAfterRun reads a later time as a reschedule made during the run.
	if (task.type === "once" && Date.parse(task.nextRun) > now.getTime()) task.nextRun = task.startedAt;
	if (options.runOwner) task.runOwner = { ...options.runOwner, startedAt: now.toISOString(), executionRevision: task.executionRevision ?? null };
	task.runAttemptId = options.runOwner?.attemptId ?? randomUUID();
	return task;
}

function clearAttempt(task) {
	delete task.runOwner;
	delete task.startedAt;
	delete task.runAttemptId;
}

function finishTaskAfterRun(task, now, ok, result) {
	const remainDisabled = task.enabled === false;
	// A one-shot starts when it is due, so a later time was set while it ran.
	const rescheduled = task.type === "once" && !remainDisabled && Date.parse(task.nextRun) > Date.parse(task.startedAt);
	appendRunHistory(task, now, result, result?.interrupted ? "interrupted" : (ok ? "success" : "error"));
	delete task.interruptedRun;
	clearAttempt(task);
	task.runCount = (Number.isInteger(task.runCount) ? task.runCount : 0) + 1;
	task.lastRun = now.toISOString();
	task.lastStatus = ok ? "success" : "error";
	if (ok) delete task.lastError;
	if (result !== undefined) task.result = result;
	const reachedMaxRuns = task.maxRuns !== undefined && task.runCount >= task.maxRuns;
	const stopOn = task.action === "shell" ? normalizeStopOn(task.stopOn) : "never";
	// An interruption says nothing about the command's result.
	const stoppedOnResult = result?.superseded !== true && result?.interrupted !== true && stopOn !== "never" && ((stopOn === "success" && ok) || (stopOn === "failure" && !ok));
	const finished = (task.type === "once" && !rescheduled) || reachedMaxRuns || (!remainDisabled && stoppedOnResult);
	if ((!finished || result?.interrupted) && task.expiresAt && Date.parse(task.expiresAt) <= now.getTime()) {
		task.enabled = false;
		task.status = "expired";
		task.expiredAt = now.toISOString();
		task.nextRun = undefined;
		return task;
	}
	if (finished) {
		task.enabled = false;
		task.status = ok ? "fired" : "failed";
		if (stoppedOnResult) task.stopReason = `Stopped because stopOn=${stopOn} matched the ${ok ? "successful" : "failed"} shell result`;
		task.firedAt = ok ? now.toISOString() : task.firedAt;
		task.failedAt = ok ? task.failedAt : now.toISOString();
		task.nextRun = undefined;
		return task;
	}

	if (remainDisabled) {
		task.enabled = false;
		task.status = "pending";
		task.nextRun = undefined;
		return task;
	}

	task.enabled = true;
	task.status = "pending";
	if (rescheduled) return task;
	try {
		const validated = validateTaskSchedule(task.type, task.schedule, now);
		task.nextRun = validated.nextRun;
		task.dueAt = validated.dueAt;
		if (validated.intervalMs !== undefined) task.intervalMs = validated.intervalMs;
		if (task.backoff) {
			const nextInterval = Math.min(task.backoff.maxIntervalMs, Math.round(task.backoff.currentIntervalMs * task.backoff.factor));
			if (!Number.isSafeInteger(nextInterval)) throw new Error("backoff interval exceeds safe timer range");
			task.backoff.currentIntervalMs = nextInterval;
			task.nextRun = new Date(now.getTime() + nextInterval).toISOString();
			task.dueAt = task.nextRun;
		}
	} catch {
		task.enabled = false;
		task.status = ok ? "fired" : "failed";
		task.nextRun = undefined;
	}
	return task;
}

function finishStoppedShellAttempt(task, now, result) {
	appendRunHistory(task, now, { killed: result?.killed, wakeReason: "cancelled", wakeDisposition: "not-requested" }, "cancelled");
	clearAttempt(task);
	delete task.interruptedRun;
	if (task.status === "running") task.status = "pending";
	if (task.lastStatus === "running") delete task.lastStatus;
	return task;
}

function markScheduledTaskCompleted(tasks, idOrPrefix, nowValue = new Date(), result, options = {}) {
	const now = asDate(nowValue);
	const task = requireTask(tasks, idOrPrefix);
	if (task.runOwner?.stopRequested === true) return finishStoppedShellAttempt(task, now, result);
	if (task.status === "cancelled") {
		appendRunHistory(task, now, result, "cancelled");
		clearAttempt(task);
		return task;
	}
	const historyResult = result && typeof result === "object" ? { ...result } : result;
	if (historyResult && options.wakeReason !== undefined) historyResult.wakeReason = options.wakeReason;
	if (historyResult && options.wakeDisposition !== undefined) historyResult.wakeDisposition = options.wakeDisposition;
	const ok = options.ok === undefined
		? (task.action === "shell" ? shellResultOk(result) : true)
		: options.ok !== false;
	return finishTaskAfterRun(task, now, ok, historyResult);
}

function markScheduledTaskFired(tasks, idOrPrefix, nowValue = new Date(), result) {
	return markScheduledTaskCompleted(tasks, idOrPrefix, nowValue, result, { ok: true });
}

function markScheduledTaskFailed(tasks, idOrPrefix, nowValue = new Date(), error, options = {}) {
	const task = requireTask(tasks, idOrPrefix);
	if (task.runOwner?.stopRequested === true) return finishStoppedShellAttempt(task, asDate(nowValue));
	if (task.status === "cancelled") {
		appendRunHistory(task, asDate(nowValue), {error: error instanceof Error ? error.message : String(error), wakeReason: "execution-error", wakeDisposition: "not-requested"}, "cancelled");
		clearAttempt(task);
		return task;
	}
	task.lastError = error instanceof Error ? error.message : String(error);
	return finishTaskAfterRun(task, asDate(nowValue), false, { error: task.lastError, superseded: options.superseded === true, interrupted: task.interruptedRun, wakeReason: task.interruptedRun ? "interrupted" : "execution-error", wakeDisposition: "not-requested" });
}

function hasUnfinishedAttempt(task) {
	return task.status === "running" || task.runOwner?.stopRequested === true || (task.status === "cancelled" && Boolean(task.runOwner));
}

function recoverInterruptedTasks(tasks, nowValue = new Date(), options = {}) {
	const now = asDate(nowValue);
	const interrupted = tasks.filter(
		(task) => hasUnfinishedAttempt(task) && !options.isOwnerActive?.(task.runOwner),
	);
	for (const task of interrupted) {
		if (task.runOwner?.stopRequested === true) {
			finishStoppedShellAttempt(task, now);
			continue;
		}
		const error = new Error("Scheduled task was interrupted before completion");
		if (task.enabled === false || task.status === "cancelled") {
			// Preserve an external cancellation or disable while clearing the abandoned run.
			const cancelled = task.status === "cancelled";
			if (!cancelled) {
				task.status = "pending";
				task.lastStatus = "error";
				task.lastError = error.message;
				task.nextRun = undefined;
			}
			appendRunHistory(task, now, {error: error.message, wakeReason: "interrupted", wakeDisposition: "not-requested"}, cancelled ? "cancelled" : "interrupted");
			clearAttempt(task);
			continue;
		}
		const attemptId = runAttemptId(task);
		const superseded = task.runOwner?.executionRevision !== undefined
			&& task.runOwner.executionRevision !== (task.executionRevision ?? null);
		const noticePending = !superseded && task.action === "shell" && task.type === "once" && attemptId && task.startedAt
			&& typeof task.runOwner?.sessionFile === "string" && task.runOwner.sessionFile;
		task.lastError = error.message;
		finishTaskAfterRun(task, now, false, {
			attemptId, executionRevision: task.executionRevision, error: error.message, interrupted: true, superseded,
			wakeReason: "interrupted", wakeDisposition: noticePending ? "pending" : "not-requested",
		});
	}
	return interrupted;
}

module.exports = {
	markScheduledTaskRunning,
	markScheduledTaskCompleted,
	markScheduledTaskFired,
	markScheduledTaskFailed,
	hasUnfinishedAttempt,
	recoverInterruptedTasks,
};
