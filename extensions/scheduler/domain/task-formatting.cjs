const { SECOND, MINUTE, HOUR, DAY, asDate } = require("./time.cjs");
const { compactSpaces } = require("./text.cjs");
const { PAYLOAD_FIELDS } = require("./task-validation.cjs");
const { nextCronRun } = require("./cron.cjs");
const { sortByNextRun, pendingTasks } = require("./task-selection.cjs");

function taskSummary(task) {
	// An edited task can retain fields from a previous action. Legacy objects
	// without an action still use the original fallback order.
	const raw = compactSpaces(task[PAYLOAD_FIELDS[task.action]] ?? task.command ?? task.prompt ?? task.message);
	return raw.length > 100 ? `${raw.slice(0, 97)}...` : raw;
}

function parseWidgetPreference(env = {}) {
	const raw = typeof env.PI_SCHEDULER_WIDGET === "string" ? env.PI_SCHEDULER_WIDGET.trim().toLowerCase() : "";
	if (raw === "collapsed") return { enabled: true, collapsed: true };
	if (raw === "expanded") return { enabled: true, collapsed: false };
	if (raw === "off") return { enabled: false, collapsed: false };
	return undefined;
}

function formatRelativeTime(dueAt, nowValue = new Date()) {
	const now = asDate(nowValue).getTime();
	let diff = Date.parse(dueAt) - now;
	if (!Number.isFinite(diff) || diff <= 0) return "due now";

	const parts = [];
	const units = [
		["d", DAY],
		["h", HOUR],
		["m", MINUTE],
		["s", SECOND],
	];
	for (const [label, size] of units) {
		const value = Math.floor(diff / size);
		if (value > 0) {
			parts.push(`${value}${label}`);
			diff -= value * size;
		}
		if (parts.length >= 2) break;
	}
	return `in ${parts.join(" ") || "<1s"}`;
}

function formatAbsoluteTime(nextRun, nowValue = new Date()) {
	const date = new Date(nextRun);
	if (!Number.isFinite(date.getTime())) return "unknown";
	const now = asDate(nowValue);
	const tomorrow = new Date(now);
	tomorrow.setDate(tomorrow.getDate() + 1);

	const timeStr = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });

	if (date.toDateString() === now.toDateString()) {
		return `at ${timeStr}`;
	}
	if (date.toDateString() === tomorrow.toDateString()) {
		return `tomorrow at ${timeStr}`;
	}
	return `on ${date.toLocaleDateString([], { month: "short", day: "numeric" })} at ${timeStr}`;
}

function formatSchedule(task) {
	if (task.type === "interval") return `every ${task.schedule}`;
	if (task.type === "cron") return `cron ${task.schedule}`;
	return task.schedule ?? task.whenText ?? task.dueAt;
}

// Cron occurrences outside the catch-up limits are skipped without a write, so
// the saved time can be one that will never run.
function displayedNextRun(task, nowValue) {
	const now = asDate(nowValue);
	if (task.type !== "cron" || task.status !== "pending" || !(Date.parse(task.nextRun) <= now.getTime())) return task.nextRun;
	return nextCronRun(task.schedule, now)?.toISOString() ?? task.nextRun;
}

function withDisplayedNextRun(tasks, nowValue = new Date()) {
	return sortByNextRun(tasks.map(task => ({ ...task, nextRun: displayedNextRun(task, nowValue) })));
}

// The widget refreshes every second. Only an overdue cron can change the
// order or need a copy with a different time for display.
function pendingForDisplay(tasks, nowValue = new Date()) {
	const pending = pendingTasks(tasks);
	if (pending.some(task => task.type === "cron" && Date.parse(task.nextRun) <= nowValue)) {
		return withDisplayedNextRun(pending, nowValue);
	}
	return pending;
}

function formatTaskLine(task, nowValue = new Date()) {
	const label = task.name || task.title || task.id;
	const nextRun = displayedNextRun(task, nowValue);
	const next = nextRun ? `${formatRelativeTime(nextRun, nowValue)} (${new Date(nextRun).toLocaleString()})` : "no next run";
	const enabled = task.enabled === false ? "disabled" : "enabled";
	const last = task.lastStatus ? ` last=${task.lastStatus}` : "";
	const expiry = task.expiresAt ? ` expiresAt=${task.expiresAt}` : "";
	return `- ${task.id} ${label} next=${next} [${task.action}/${task.type}] ${enabled} status=${task.status} runs=${task.runCount ?? 0}${last}${expiry} schedule=${formatSchedule(task)} :: ${taskSummary(task)}`;
}

function formatTaskList(tasks, nowValue = new Date(), options = {}) {
	const list = options.includeAll ? withDisplayedNextRun(tasks, nowValue) : pendingForDisplay(tasks, asDate(nowValue));
	if (list.length === 0) return options.includeAll ? "No scheduled tasks." : "No active scheduled tasks.";
	const title = options.includeAll ? "Scheduled tasks:" : "Active scheduled tasks:";
	const lines = [title];
	for (const task of list) {
		lines.push(formatTaskLine(task, nowValue));
		if (options.includeHistory && task.history?.length) {
			for (const run of task.history) {
				const exit = Number.isSafeInteger(run.outcome?.exitCode) ? ` exit=${run.outcome.exitCode}` : "";
				const killed = run.outcome?.killed === true ? " killed" : "";
				lines.push(`  · ${run.attemptId} ${run.outcome?.status ?? "unknown"}${exit}${killed} ${run.completedAt} (${run.durationMs}ms)${run.wakeDisposition ? ` wake=${run.wakeDisposition}` : ""}${run.wakeError ? ` (${compactSpaces(run.wakeError)})` : ""}`);
			}
		}
	}
	return lines.join("\n");
}

module.exports = {
	taskSummary,
	parseWidgetPreference,
	formatRelativeTime,
	formatAbsoluteTime,
	pendingForDisplay,
	withDisplayedNextRun,
	formatTaskLine,
	formatTaskList,
};
