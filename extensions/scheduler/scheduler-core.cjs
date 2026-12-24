// Preserve the original CommonJS entry point and resolve the domain modules
// from the package itself even when Pi preserves a symlink to this file.
const { realpathSync } = require("node:fs");
const { createRequire } = require("node:module");
const load = createRequire(realpathSync(__filename));

const { SECOND, MINUTE, HOUR, DAY } = load("./domain/time.cjs");
const { parseDurationMs, parseWhen } = load("./domain/schedule-parser.cjs");
const { splitScheduleCommand } = load("./domain/command-parser.cjs");
const {
	VALID_ACTIONS,
	VALID_TYPES,
	VALID_STATUSES,
	VALID_SCOPES,
	VALID_WAKE_ON,
	VALID_STOP_ON,
	normalizeAction,
	normalizeType,
	normalizeScope,
	normalizeWakeOn,
	normalizeStopOn,
	normalizeBackoff,
	validateTaskSchedule,
} = load("./domain/task-validation.cjs");
const { latestMissedCronRun } = load("./domain/cron.cjs");
const {
	shellResultFingerprint,
	isShellTaskQuiet,
	quietShellOutcomeNotice,
	shouldWakeForShellResult,
	shouldWakeForInterruptedShell,
	selectShellFollowUpPrompt,
} = load("./domain/shell-policy.cjs");
const {
	taskMatchesScope,
	pendingTasks,
	canClaimTask,
	expireOverdueTasks,
	dueTasks,
	findTask,
} = load("./domain/task-selection.cjs");
const { failMissedLastCrons, parseCatchUpOptions, selectCatchUpCronTasks } = load("./domain/catch-up.cjs");
const { generateId, createScheduledTask } = load("./domain/task-creation.cjs");
const { normalizeTask, sanitizeTasks } = load("./domain/task-restore.cjs");
const {
	cancelScheduledTask,
	disableScheduledTask,
	stepsToEnable,
	enableScheduledTask,
	removeScheduledTask,
	updateScheduledTask,
} = load("./domain/task-operations.cjs");
const {
	markScheduledTaskRunning,
	markScheduledTaskCompleted,
	markScheduledTaskFired,
	markScheduledTaskFailed,
	hasUnfinishedAttempt,
	recoverInterruptedTasks,
} = load("./domain/task-lifecycle.cjs");
const {
	taskSummary,
	parseWidgetPreference,
	formatRelativeTime,
	formatAbsoluteTime,
	withDisplayedNextRun,
	formatTaskLine,
	formatTaskList,
} = load("./domain/task-formatting.cjs");

module.exports = {
	latestMissedCronRun,
	findTask,
	stepsToEnable,
	VALID_ACTIONS,
	VALID_TYPES,
	VALID_STATUSES,
	VALID_SCOPES,
	VALID_WAKE_ON,
	VALID_STOP_ON,
	SECOND,
	MINUTE,
	HOUR,
	DAY,
	parseDurationMs,
	parseWhen,
	validateTaskSchedule,
	splitScheduleCommand,
	normalizeAction,
	normalizeType,
	normalizeScope,
	normalizeWakeOn,
	normalizeBackoff,
	normalizeStopOn,
	generateId,
	createScheduledTask,
	normalizeTask,
	sanitizeTasks,
	taskMatchesScope,
	pendingTasks,
	canClaimTask,
	expireOverdueTasks,
	failMissedLastCrons,
	dueTasks,
	parseCatchUpOptions,
	parseWidgetPreference,
	selectCatchUpCronTasks,
	hasUnfinishedAttempt,
	recoverInterruptedTasks,
	shellResultFingerprint,
	cancelScheduledTask,
	disableScheduledTask,
	enableScheduledTask,
	removeScheduledTask,
	updateScheduledTask,
	markScheduledTaskRunning,
	markScheduledTaskCompleted,
	markScheduledTaskFired,
	markScheduledTaskFailed,
	shouldWakeForShellResult,
	shouldWakeForInterruptedShell,
	selectShellFollowUpPrompt,
	isShellTaskQuiet,
	quietShellOutcomeNotice,
	formatAbsoluteTime,
	formatRelativeTime,
	formatTaskLine,
	formatTaskList,
	taskSummary,
	withDisplayedNextRun,
};
