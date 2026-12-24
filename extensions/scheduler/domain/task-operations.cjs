const { randomUUID } = require("node:crypto");
const { asDate } = require("./time.cjs");
const { compactSpaces, trimText } = require("./text.cjs");
const {
	PAYLOAD_FIELDS,
	normalizeAction,
	normalizeScope,
	normalizeWakeOn,
	normalizeStopOn,
	normalizeMaxRuns,
	validateTimeoutMs,
	normalizeBackoff,
	expiryAtFromInput,
	validateTaskSchedule,
	validateShellOptions,
} = require("./task-validation.cjs");
const { isTerminal, setScopeCwd, canClaimTask, requireTask } = require("./task-selection.cjs");

function requestShellStop(task) {
	// Keep the request on the exact claim, including across disable/enable between refreshes.
	if (task.action === "shell" && task.runOwner?.attemptId) task.runOwner.stopRequested = true;
}

function cancelScheduledTask(tasks, idOrPrefix, nowValue = new Date()) {
	const now = asDate(nowValue);
	const task = requireTask(tasks, idOrPrefix);
	if (task.status === "cancelled") throw new Error(`Scheduled task ${task.id} is already cancelled`);
	requestShellStop(task);
	task.enabled = false;
	task.status = "cancelled";
	task.cancelledAt = now.toISOString();
	task.nextRun = undefined;
	return task;
}

function disableScheduledTask(tasks, idOrPrefix, nowValue = new Date()) {
	const now = asDate(nowValue);
	const task = requireTask(tasks, idOrPrefix);
	requestShellStop(task);
	task.enabled = false;
	task.disabledAt = now.toISOString();
	task.nextRun = undefined;
	return task;
}

function refuseSpentMaxRuns(task, maxRuns) {
	if (maxRuns !== undefined && task.runCount >= maxRuns) {
		throw new Error(`Scheduled task ${task.id} already ran ${task.runCount} of ${maxRuns} times; raise maxRuns to run it again`);
	}
}

// What an update has to pass before a finished task can run again.
function stepsToEnable(task, nowValue = new Date()) {
	const steps = [];
	try {
		validateTaskSchedule(task.type, task.schedule, nowValue);
	} catch {
		steps.push("set a new schedule");
	}
	if (task.maxRuns !== undefined && task.runCount >= task.maxRuns) steps.push("raise maxRuns");
	if (!canClaimTask(task, nowValue)) steps.push("renew expiresIn");
	return [steps.join(", "), "pass enabled: true"].filter(Boolean).join(" and ");
}

function enableScheduledTask(tasks, idOrPrefix, nowValue = new Date()) {
	const task = requireTask(tasks, idOrPrefix);
	if (task.status === "expired" || !canClaimTask(task, nowValue)) throw new Error(`Scheduled task ${task.id} is expired; renew expiresIn before enabling`);
	refuseSpentMaxRuns(task, task.maxRuns);
	// Already on. A new time would be read as a reschedule, and run it twice.
	if (task.type === "once" && task.status === "running" && task.enabled !== false) return task;
	const validated = validateTaskSchedule(task.type ?? "once", task.schedule ?? task.whenText ?? task.dueAt, nowValue);
	const backoff = task.backoff && normalizeBackoff(task.backoff, validated.intervalMs, nowValue);
	if (task.status === "cancelled" || task.status === "failed" || task.status === "fired") task.status = "pending";
	delete task.stopReason;
	task.enabled = true;
	task.type = validated.type;
	task.schedule = validated.schedule;
	if (validated.intervalMs !== undefined) task.intervalMs = validated.intervalMs;
	if (backoff) task.backoff = { ...backoff, currentIntervalMs: validated.intervalMs };
	task.nextRun = validated.nextRun;
	task.dueAt = validated.dueAt;
	return task;
}

function removeScheduledTask(tasks, idOrPrefix) {
	const task = requireTask(tasks, idOrPrefix);
	const index = tasks.indexOf(task);
	if (index >= 0) tasks.splice(index, 1);
	return task;
}

function resetChangeBaseline(task) {
	delete task.lastResultFingerprint;
	delete task.wakeOnChangeKey;
	task.wakeOnChangeRevision = randomUUID();
}

function updateScheduledTask(tasks, idOrPrefix, updates = {}, nowValue = new Date()) {
	const task = requireTask(tasks, idOrPrefix);
	// Validate against a draft. Replace backoff rather than editing it in place,
	// and only signal the shared claim after the edit has been accepted.
	const draft = { ...task };
	applyUpdates(draft, updates, nowValue);
	if (updates.enabled === false) requestShellStop(draft);
	for (const key of Object.keys(task)) {
		if (!Object.hasOwn(draft, key)) delete task[key];
	}
	return Object.assign(task, draft);
}

function applyUpdates(task, updates, nowValue) {
	const scheduleChanged = updates.schedule !== undefined || updates.when !== undefined || updates.whenText !== undefined || updates.type !== undefined;
	const resetBackoff = scheduleChanged || updates.backoff !== undefined || updates.enabled === true;
	let validated;
	if (resetBackoff) {
		const nextType = updates.type !== undefined ? updates.type : task.type;
		const nextSchedule = updates.schedule ?? updates.whenText ?? updates.when ?? task.schedule ?? task.whenText;
		validated = validateTaskSchedule(nextType, nextSchedule, nowValue);
		const input = updates.backoff !== undefined ? updates.backoff : task.backoff;
		if (input != null && typeof input !== "object") throw new Error("backoff must be an object");
		if (input == null) delete task.backoff;
		else task.backoff = normalizeBackoff({ ...input, currentIntervalMs: undefined }, validated.intervalMs, nowValue);
	}
	applyAction(task, updates);
	if (updates.type !== undefined) task.type = validated.type;
	applyRunLimits(task, updates, nowValue);
	applyLocation(task, updates);
	for (const field of ["name", "title", "description"]) {
		if (updates[field] !== undefined) task[field] = compactSpaces(updates[field]);
	}

	if (scheduleChanged || (task.type === "interval" && updates.backoff !== undefined) || (updates.enabled === true && task.backoff)) {
		task.type = validated.type;
		task.schedule = validated.schedule;
		task.whenText = validated.schedule;
		task.dueAt = validated.dueAt;
		task.nextRun = task.enabled === false ? undefined : validated.nextRun;
		if (validated.intervalMs !== undefined) task.intervalMs = validated.intervalMs;
		else delete task.intervalMs;
	} else if (task.enabled !== false && !isTerminal(task) && !task.nextRun) {
		validated ??= validateTaskSchedule(task.type ?? "once", task.schedule ?? task.whenText, nowValue);
		task.nextRun = validated.nextRun;
		task.dueAt = validated.dueAt;
	}
}

function applyRunLimits(task, updates, nowValue) {
	const renewed = updates.expiresIn !== undefined;
	const newExpiry = renewed && updates.expiresIn !== null ? expiryAtFromInput(updates.expiresIn, nowValue) : undefined;
	if (updates.enabled === true && !renewed && (task.status === "expired" || !canClaimTask(task, nowValue))) {
		throw new Error(`Scheduled task ${task.id} is expired; renew expiresIn before enabling`);
	}

	const willRun = updates.enabled ?? ((renewed && task.status === "expired") || (task.enabled !== false && !isTerminal(task)));
	if (updates.maxRuns !== undefined) task.maxRuns = normalizeMaxRuns(updates.maxRuns);
	if (willRun && (updates.maxRuns !== undefined || updates.enabled === true || renewed)) {
		refuseSpentMaxRuns(task, task.maxRuns);
	}
	if (updates.enabled === false) {
		// The time of the run in progress is past: enabling it again needs a new one.
		if (task.type === "once" && task.status === "running") task.nextRun = undefined;
	}
	if (updates.enabled !== undefined) task.enabled = Boolean(updates.enabled);
	if (updates.enabled === true && (task.status === "cancelled" || task.status === "failed" || task.status === "fired")) {
		task.status = "pending";
		delete task.stopReason;
	}
	if (renewed) {
		if (newExpiry === undefined) delete task.expiresAt;
		else task.expiresAt = newExpiry;
		if (task.status === "expired") {
			task.status = "pending";
			task.enabled = updates.enabled === undefined ? true : Boolean(updates.enabled);
			delete task.expiredAt;
		}
	}
}

function applyLocation(task, updates) {
	if (updates.scope !== undefined) task.scope = normalizeScope(updates.scope);
	const scopeCwd = updates.scopeCwd ?? task.scopeCwd ?? task.cwd;
	if (updates.cwd !== undefined) {
		const cwd = String(updates.cwd);
		if (cwd !== task.cwd) {
			task.executionRevision = randomUUID();
			resetChangeBaseline(task);
		}
		task.cwd = cwd;
	}
	setScopeCwd(task, scopeCwd);
	if (updates.sessionFile === null) delete task.sessionFile;
	else if (updates.sessionFile !== undefined) task.sessionFile = String(updates.sessionFile);
}

function applyAction(task, updates) {
	const nextAction = updates.action !== undefined ? normalizeAction(updates.action) : task.action;
	validateShellOptions(updates, nextAction);
	const payloadField = PAYLOAD_FIELDS[nextAction];
	const payload = updates[payloadField] !== undefined ? updates[payloadField] : task[payloadField];
	if ((updates.action !== undefined || updates[payloadField] !== undefined) && !trimText(payload)) {
		throw new Error(`${payloadField} is required for ${nextAction} scheduled tasks`);
	}
	if (nextAction !== task.action) task.executionRevision = randomUUID();
	if (updates.action !== undefined) task.action = nextAction;
	if (updates.timeoutMs !== undefined) task.timeoutMs = validateTimeoutMs(updates.timeoutMs);
	for (const field of ["followUpPrompt", "successPrompt", "failurePrompt"]) {
		if (updates[field] !== undefined) task[field] = trimText(updates[field]) || undefined;
	}
	if (updates.wakeOn !== undefined) {
		const wakeOn = normalizeWakeOn(updates.wakeOn, true);
		if (wakeOn === "change" && task.wakeOn !== "change") {
			resetChangeBaseline(task);
		}
		task.wakeOn = wakeOn;
	}
	if (updates.stopOn !== undefined) {
		task.stopOn = normalizeStopOn(updates.stopOn);
		delete task.stopReason;
	}
	if (updates.quiet === null) delete task.quiet;
	else if (updates.quiet !== undefined) task.quiet = updates.quiet;
	if (updates.action !== undefined && task.action !== "shell") {
		delete task.stopOn;
		delete task.quiet;
	}
	if (updates.prompt !== undefined) task.prompt = trimText(updates.prompt);
	if (updates.message !== undefined) task.message = trimText(updates.message);
	if (updates.command !== undefined) {
		const command = trimText(updates.command);
		if (command !== task.command) {
			task.executionRevision = randomUUID();
			resetChangeBaseline(task);
		}
		task.command = command;
	}
	if (updates.triggerTurn !== undefined) task.triggerTurn = Boolean(updates.triggerTurn);
}

module.exports = {
	cancelScheduledTask,
	disableScheduledTask,
	stepsToEnable,
	enableScheduledTask,
	removeScheduledTask,
	updateScheduledTask,
};
