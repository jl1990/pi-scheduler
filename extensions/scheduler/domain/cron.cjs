const { Cron } = require("croner");
const { asDate } = require("./time.cjs");

// Null when the expression has no occurrence after now.
function nextCronRun(schedule, now) {
	const cron = new Cron(schedule, { paused: true });
	const next = cron.nextRun(now);
	cron.stop();
	return next;
}

function hasValidCron(schedule, now) {
	try {
		nextCronRun(schedule, now);
		return true;
	} catch {
		return false;
	}
}

function latestMissedCronRun(task, nowValue) {
	const now = asDate(nowValue);
	const persistedNext = Date.parse(task.nextRun ?? task.dueAt ?? "");
	if (!Number.isFinite(persistedNext) || persistedNext > now.getTime()) return undefined;

	let cron;
	try {
		cron = new Cron(task.schedule, { paused: true });
		const [latest] = cron.previousRuns(1, now);
		if (latest && latest.getTime() >= persistedNext && latest.getTime() <= now.getTime()) return latest;
	} catch {
		return undefined;
	} finally {
		cron?.stop();
	}
	return new Date(persistedNext);
}

module.exports = { nextCronRun, hasValidCron, latestMissedCronRun };
