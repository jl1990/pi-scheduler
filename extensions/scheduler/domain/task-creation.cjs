const { asDate } = require("./time.cjs");
const { compactSpaces, trimText } = require("./text.cjs");
const {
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
const { hasShellFollowUpPrompt } = require("./shell-policy.cjs");
const { setScopeCwd } = require("./task-selection.cjs");

function generateId(nowValue = new Date()) {
	const now = asDate(nowValue);
	return `task_${now.getTime().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function createScheduledTask(input, nowValue = new Date(), idFn = generateId) {
	const now = asDate(nowValue);
	const action = normalizeAction(input.action);
	const schedule = input.schedule ?? input.whenText ?? input.when ?? input.due ?? "";
	const validated = validateTaskSchedule(input.type, schedule, now);
	const enabled = input.enabled === undefined ? true : Boolean(input.enabled);
	const hasShellPrompt = hasShellFollowUpPrompt(input);
	validateShellOptions(input, action);

	const task = {
		id: idFn(now),
		action,
		type: validated.type,
		schedule: validated.schedule,
		whenText: compactSpaces(input.whenText ?? input.when ?? validated.schedule),
		status: "pending",
		enabled,
		createdAt: now.toISOString(),
		dueAt: validated.dueAt,
		nextRun: enabled ? validated.nextRun : undefined,
		runCount: 0,
		scope: normalizeScope(input.scope),
	};

	if (validated.intervalMs !== undefined) task.intervalMs = validated.intervalMs;
	if (input.backoff !== undefined) task.backoff = normalizeBackoff(input.backoff, validated.intervalMs, now);
	if (input.title !== undefined) task.title = compactSpaces(input.title);
	if (input.name !== undefined) task.name = compactSpaces(input.name);
	if (input.description !== undefined) task.description = compactSpaces(input.description);
	if (input.cwd) task.cwd = String(input.cwd);
	setScopeCwd(task, input.scopeCwd);
	if (input.sessionFile) task.sessionFile = String(input.sessionFile);
	if (input.maxRuns !== undefined) task.maxRuns = normalizeMaxRuns(input.maxRuns);
	if (input.expiresIn !== undefined) task.expiresAt = expiryAtFromInput(input.expiresIn, now);

	const message = trimText(input.message ?? input.payload ?? "");
	const prompt = trimText(input.prompt ?? input.payload ?? input.message ?? "");
	const command = trimText(input.command ?? input.payload ?? "");

	if (action === "notify") {
		if (!message) throw new Error("message is required for notify scheduled tasks");
		task.message = message;
	} else if (action === "prompt") {
		if (!prompt) throw new Error("prompt is required for prompt scheduled tasks");
		task.prompt = prompt;
	} else if (action === "shell") {
		if (!command) throw new Error("command is required for shell scheduled tasks");
		task.command = command;
		const timeoutMs = validateTimeoutMs(input.timeoutMs);
		if (timeoutMs !== undefined) task.timeoutMs = timeoutMs;
		const followUpPrompt = trimText(input.followUpPrompt ?? "");
		const successPrompt = trimText(input.successPrompt ?? "");
		const failurePrompt = trimText(input.failurePrompt ?? "");
		if (followUpPrompt) task.followUpPrompt = followUpPrompt;
		if (successPrompt) task.successPrompt = successPrompt;
		if (failurePrompt) task.failurePrompt = failurePrompt;
		task.wakeOn = normalizeWakeOn(input.wakeOn, hasShellPrompt);
		task.stopOn = normalizeStopOn(input.stopOn);
		if (input.quiet != null) task.quiet = input.quiet;
	} else if (action === "message") {
		if (!message) throw new Error("message is required for message scheduled tasks");
		task.message = message;
		if (input.triggerTurn !== undefined) task.triggerTurn = Boolean(input.triggerTurn);
	}

	return task;
}

module.exports = { generateId, createScheduledTask };
