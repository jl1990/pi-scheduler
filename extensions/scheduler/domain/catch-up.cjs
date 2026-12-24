const { MINUTE, HOUR, asDate } = require("./time.cjs");
const { nextCronRun, latestMissedCronRun } = require("./cron.cjs");
const { canClaimTask } = require("./task-selection.cjs");

const DEFAULT_CATCHUP_WINDOW_HOURS = 24;
const DEFAULT_CATCHUP_MAX_FIRE = 5;

// A cron that missed its last occurrence waits for nothing once catch-up will
// not run it. For a minute, its own timer may still fire.
function failMissedLastCrons(tasks, nowValue, { windowHours, maxFire }) {
	const now = asDate(nowValue);
	const keptMs = Math.max(MINUTE, maxFire > 0 ? windowHours * HOUR : 0);
	for (const task of tasks) {
		if (task.type !== "cron" || task.enabled === false || task.status !== "pending" || nextCronRun(task.schedule, now)) continue;
		const missedAt = latestMissedCronRun(task, now);
		if (!missedAt || now.getTime() - missedAt.getTime() <= keptMs) continue;
		task.enabled = false;
		task.status = "failed";
		task.lastStatus = "error";
		task.lastError = `Missed its last occurrence (${missedAt.toISOString()})`;
		task.nextRun = undefined;
	}
}

function parseCatchUpOptions(env = {}) {
	const rawWindow = typeof env.PI_SCHEDULER_CATCHUP_WINDOW_H === "string"
		? env.PI_SCHEDULER_CATCHUP_WINDOW_H.trim()
		: env.PI_SCHEDULER_CATCHUP_WINDOW_H;
	const parsedWindow = rawWindow === undefined || rawWindow === "" ? Number.NaN : Number(rawWindow);
	const windowHours = Number.isFinite(parsedWindow) && parsedWindow >= 0 && Number.isFinite(parsedWindow * HOUR)
		? parsedWindow
		: DEFAULT_CATCHUP_WINDOW_HOURS;

	const rawMax = typeof env.PI_SCHEDULER_CATCHUP_MAX === "string"
		? env.PI_SCHEDULER_CATCHUP_MAX.trim()
		: env.PI_SCHEDULER_CATCHUP_MAX;
	const parsedMax = rawMax === undefined || rawMax === "" ? Number.NaN : Number(rawMax);
	const maxFire = Number.isSafeInteger(parsedMax) && parsedMax >= 0 ? parsedMax : DEFAULT_CATCHUP_MAX_FIRE;
	return { windowHours, maxFire };
}

function selectCatchUpCronTasks(tasks, nowValue = new Date(), options = {}) {
	const now = asDate(nowValue);
	const windowHours = Number(options.windowHours);
	const maxFire = Number(options.maxFire);
	if (!Number.isFinite(windowHours) || windowHours < 0 || !Number.isSafeInteger(maxFire) || maxFire <= 0) return [];
	const windowMs = windowHours * HOUR;
	if (!Number.isFinite(windowMs)) return [];

	return tasks
		.filter((task) => task.type === "cron" && task.enabled !== false && task.status === "pending" && canClaimTask(task, now))
		.map((task) => ({ task, missedAt: latestMissedCronRun(task, now) }))
		.filter((entry) => entry.missedAt && now.getTime() - entry.missedAt.getTime() <= windowMs)
		.sort((a, b) => b.missedAt.getTime() - a.missedAt.getTime())
		.slice(0, maxFire);
}

module.exports = { failMissedLastCrons, parseCatchUpOptions, selectCatchUpCronTasks };
