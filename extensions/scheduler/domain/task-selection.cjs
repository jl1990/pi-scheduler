const { asDate } = require("./time.cjs");
const { compactSpaces } = require("./text.cjs");

function isTerminal(task) {
	return task.status === "fired" || task.status === "cancelled" || task.status === "failed" || task.status === "expired";
}

function nextRunTime(task) {
	const time = Date.parse(task.nextRun ?? task.dueAt ?? "");
	return Number.isFinite(time) ? time : Number.POSITIVE_INFINITY;
}

// Parse each timestamp once, even when sorting a large backlog.
function sortByNextRun(tasks) {
	return tasks.map(task => ({ task, time: nextRunTime(task) }))
		.sort((a, b) => a.time - b.time)
		.map(entry => entry.task);
}

// The project a cwd-scoped task belongs to, saved only when its command runs in
// another directory.
function setScopeCwd(task, scopeCwd) {
	if (task.scope === "cwd" && scopeCwd && scopeCwd !== task.cwd) task.scopeCwd = String(scopeCwd);
	else delete task.scopeCwd;
}

function taskMatchesScope(task, context = {}) {
	const scope = task.scope ?? "session";
	if (scope === "global") return true;
	if (scope === "cwd") return Boolean(context.cwd && (task.scopeCwd ?? task.cwd) === context.cwd);
	return Boolean(task.sessionFile && context.sessionFile && task.sessionFile === context.sessionFile);
}

function pendingTasks(tasks) {
	return sortByNextRun(tasks.filter(task => task.enabled !== false && !isTerminal(task)));
}

function canClaimTask(task, nowValue = new Date()) {
	if (task?.expiresAt === undefined) return true;
	const expiry = Date.parse(task.expiresAt);
	return Number.isFinite(expiry) && asDate(nowValue).getTime() < expiry;
}

function expireOverdueTasks(tasks, nowValue = new Date()) {
	const now = asDate(nowValue);
	const expired = [];
	for (const task of tasks) {
		if (isTerminal(task) || task.status === "running" || !task.expiresAt) continue;
		if (Date.parse(task.expiresAt) <= now.getTime()) {
			task.enabled = false;
			task.status = "expired";
			task.expiredAt = now.toISOString();
			task.nextRun = undefined;
			expired.push(task);
		}
	}
	return expired;
}

function dueTasks(tasks, nowValue = new Date()) {
	const now = asDate(nowValue).getTime();
	// A refresh normally finds few due tasks. Only sort those it can run.
	return sortByNextRun(tasks.filter(task => task.enabled !== false && task.status === "pending"
		&& nextRunTime(task) <= now && canClaimTask(task, nowValue)));
}

function findTask(tasks, idOrPrefix) {
	const id = compactSpaces(idOrPrefix);
	if (!id) throw new Error("Scheduled task id or prefix is required");
	const exact = tasks.find((task) => task.id === id);
	if (exact) return exact;
	const matches = tasks.filter((task) => task.id.startsWith(id));
	if (matches.length > 1) {
		throw new Error(`Scheduled task id prefix is ambiguous: ${id} (matches ${matches.map((task) => task.id).join(", ")})`);
	}
	return matches[0];
}

function requireTask(tasks, idOrPrefix) {
	const task = findTask(tasks, idOrPrefix);
	if (!task) throw new Error(`Scheduled task not found: ${idOrPrefix}`);
	return task;
}

module.exports = {
	isTerminal,
	sortByNextRun,
	setScopeCwd,
	taskMatchesScope,
	pendingTasks,
	canClaimTask,
	expireOverdueTasks,
	dueTasks,
	findTask,
	requireTask,
};
