const { realpathSync } = require("node:fs");
const { createRequire } = require("node:module");
const { createHash, randomUUID } = require("node:crypto");

function loadCroner() {
	try {
		return require("croner");
	// Exercised by child-process tests in core-branches.test.cjs; the coverage
	// collector does not see child processes.
	/* node:coverage disable */
	} catch (error) {
		if (error?.code !== "MODULE_NOT_FOUND" || !String(error?.message ?? "").includes("'croner'")) {
			throw error;
		}
		// Pi's extension loader can preserve the npm/pnpm package symlink path. In that
		// mode Node does not walk up into pnpm's real virtual-store node_modules, so
		// resolve from this file's real path as a fallback.
		return createRequire(realpathSync(__filename))("croner");
	}
	/* node:coverage enable */
}

const { Cron } = loadCroner();

const VALID_ACTIONS = new Set(["notify", "prompt", "shell", "message"]);
const PAYLOAD_FIELDS = { notify: "message", prompt: "prompt", shell: "command", message: "message" };
const VALID_TYPES = new Set(["once", "interval", "cron"]);
const VALID_STATUSES = new Set(["pending", "running", "fired", "cancelled", "failed", "expired"]);
const VALID_LAST_STATUSES = new Set(["success", "error", "running"]);
const VALID_SCOPES = new Set(["session", "cwd", "global"]);
const VALID_WAKE_ON = new Set(["always", "failure", "success", "never", "change"]);
const VALID_STOP_ON = new Set(["success", "failure", "never"]);

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const DEFAULT_CATCHUP_WINDOW_HOURS = 24;
const DEFAULT_CATCHUP_MAX_FIRE = 5;
const DEFAULT_HISTORY_LIMIT = 10;
const MAX_TIMEOUT_MS = 2_147_483_647; // A longer Node timer fires at once.

function normalizeRunHistory(value) {
	if (!Array.isArray(value)) return undefined;
	const valid = new Map();
	for (const entry of value) {
		if (!entry || typeof entry.attemptId !== "string" || !entry.attemptId || entry.attemptId.length > 128
			|| !Number.isFinite(Date.parse(entry.startedAt)) || !Number.isFinite(Date.parse(entry.completedAt))
			|| !Number.isSafeInteger(entry.durationMs) || entry.durationMs < 0
			|| !["success", "error", "cancelled", "interrupted"].includes(entry.outcome?.status)) continue;
		const outcome = { status: entry.outcome.status, killed: entry.outcome.killed === true };
		if (Number.isSafeInteger(entry.outcome.exitCode)) outcome.exitCode = entry.outcome.exitCode;
		if (typeof entry.outcome.error === "string") outcome.error = entry.outcome.error.slice(0, 1000);
		const clean = { attemptId: entry.attemptId, startedAt: new Date(entry.startedAt).toISOString(), completedAt: new Date(entry.completedAt).toISOString(), durationMs: entry.durationMs, outcome };
		if (typeof entry.wakeReason === "string") clean.wakeReason = entry.wakeReason.slice(0, 120);
		if (outcome.status === "interrupted" && typeof entry.ownerSessionFile === "string" && entry.ownerSessionFile) clean.ownerSessionFile = entry.ownerSessionFile;
		if (["delivered", "notified", "pending", "dispatching", "suppressed", "failed", "no-followup", "session-suppressed", "expired", "not-requested"].includes(entry.wakeDisposition)) clean.wakeDisposition = entry.wakeDisposition;
		if (typeof entry.wakeError === "string") clean.wakeError = entry.wakeError.slice(0, 1000);
		valid.set(clean.attemptId, clean);
	}
	return [...valid.values()].slice(-DEFAULT_HISTORY_LIMIT);
}

function appendRunHistory(task, now, result = {}, status) {
	const attemptId = task.runAttemptId ?? task.runOwner?.attemptId ?? (task.startedAt ? `legacy-${task.startedAt}` : undefined);
	if (!attemptId || !task.startedAt) return;
	const history = normalizeRunHistory(task.history) ?? [];
	if (history.some((entry) => entry.attemptId === attemptId)) return;
	const entry = {
		attemptId, startedAt: task.startedAt, completedAt: now.toISOString(),
		durationMs: Math.max(0, now.getTime() - Date.parse(task.startedAt)),
		outcome: { status, exitCode: result?.code, killed: result?.killed, error: result?.error },
		ownerSessionFile: status === "interrupted" ? task.runOwner?.sessionFile : undefined,
		wakeReason: result?.wakeReason, wakeDisposition: result?.wakeDisposition, wakeError: result?.wakeError,
	};
	task.history = normalizeRunHistory([...history, entry]);
}

function asDate(value) {
	const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
	if (Number.isNaN(date.getTime())) throw new Error(`Invalid date: ${value}`);
	return date;
}

function compactSpaces(text) {
	return String(text ?? "").trim().replace(/\s+/g, " ");
}

// Commands, prompts and messages: line breaks and spacing are part of them.
function trimText(text) {
	return String(text ?? "").trim();
}

// The duration pattern only captures units starting with these letters.
const UNIT_MS = { s: SECOND, m: MINUTE, h: HOUR, d: DAY, w: WEEK };

function unitToMs(unit) {
	return UNIT_MS[unit[0].toLowerCase()];
}

function parseDurationMs(text) {
	let input = compactSpaces(text).toLowerCase();
	if (!input) return null;
	input = input
		.replace(/^in\s+/, "")
		.replace(/^every\s+/, "")
		.replace(/^\+/, "")
		.replace(/,/g, " ")
		.replace(/\band\b/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!input) return null;

	const re = /(\d+(?:\.\d+)?)\s*(weeks?|w|days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)/gi;
	let total = 0;
	let matched = false;
	let cursor = 0;
	let match;

	while ((match = re.exec(input)) !== null) {
		const between = input.slice(cursor, match.index);
		if (between.trim() !== "") return null;
		const value = Number(match[1]);
		const unitMs = unitToMs(match[2]);
		if (!Number.isFinite(value) || value <= 0) return null;
		total += value * unitMs;
		matched = true;
		cursor = re.lastIndex;
	}

	if (!matched || input.slice(cursor).trim() !== "") return null;
	return Math.round(total);
}

function parseTimeToken(text, options = {}) {
	const input = compactSpaces(text).toLowerCase();
	const match = input.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
	if (!match) return null;

	const hasColon = match[2] !== undefined;
	const suffix = match[3]?.toLowerCase();
	if (!hasColon && !suffix && !options.allowBareHour) return null;

	let hour = Number(match[1]);
	const minute = match[2] === undefined ? 0 : Number(match[2]);
	if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;

	if (suffix) {
		if (hour < 1 || hour > 12) return null;
		if (suffix === "am") hour = hour === 12 ? 0 : hour;
		if (suffix === "pm") hour = hour === 12 ? 12 : hour + 12;
	} else {
		if (hour < 0 || hour > 23) return null;
	}

	return { hour, minute };
}

function parseClockExpression(text, now) {
	let input = compactSpaces(text).toLowerCase();
	let dayOffset;
	let hadAt = false;

	if (input === "tomorrow") {
		const target = new Date(now.getTime());
		target.setDate(target.getDate() + 1);
		return target.getTime();
	}
	if (input === "today") return now.getTime();

	if (input.startsWith("tomorrow ")) {
		dayOffset = 1;
		input = input.slice("tomorrow".length).trim();
	} else if (input.startsWith("today ")) {
		dayOffset = 0;
		input = input.slice("today".length).trim();
	}

	if (input.startsWith("at ")) {
		hadAt = true;
		input = input.slice(3).trim();
	}

	// Empty input (from parseWhen's callers or after stripping) parses to null.
	const parsed = parseTimeToken(input, { allowBareHour: hadAt || dayOffset !== undefined });
	if (!parsed) return null;

	const target = new Date(now.getTime());
	if (dayOffset !== undefined) target.setDate(target.getDate() + dayOffset);
	target.setHours(parsed.hour, parsed.minute, 0, 0);

	if (dayOffset === undefined && target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1);
	return target.getTime();
}

function localDateMs(year, month, day) {
	const date = new Date(year, month - 1, day, 0, 0, 0, 0);
	if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return Number.NaN;
	return date.getTime();
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const WEEKDAY = "(?:mon|tues?|wed(?:nes|s)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?";
const DATE_WORD = new RegExp(`^(?:${MONTH}|${WEEKDAY}|am|pm|t|z|utc|gmt|[ecmp][sd]t)$`);
// A payload that starts with a date, or with a time, once its spaces are compact.
const ORDINAL = "\\d{1,2}(?:st|nd|rd|th)?";
// Without spaces it is only a date with its year: "MAR-12" and "dec2bin" are not.
const MONTH_DAY = `${MONTH}\\.? ${ORDINAL}|${MONTH}[-/.]?${ORDINAL}(?:,? |[-/.])\\d{4}|\\d{4}[-/. ]?${MONTH}[-/. ]?${ORDINAL}`;
const DAY_MONTH = `${ORDINAL} (?:of )?${MONTH}(?![a-z])|${ORDINAL}[-/.]?${MONTH}(?:,? |[-/.])?\\d{4}`;
const SPACED_MONTH_DAY = "(?:0?[1-9]|1[0-2]) (?:0?[1-9]|[12]\\d|3[01])";
const NUMERIC_DATE = `\\d{4} ${SPACED_MONTH_DAY}|${SPACED_MONTH_DAY} \\d{4}|`
	+ "\\d{4}([-/.])\\d{1,2}\\1\\d{1,2}|\\d{1,2}([-/.])\\d{1,2}\\2\\d{4}|\\d{1,2}([-/])\\d{1,2}\\3\\d{2}";
const LEADING_DATE = new RegExp(`^(?:on )?(?:${WEEKDAY},? )?(?:the )?(?:(?:${NUMERIC_DATE}|${MONTH_DAY})(?![\\d:])|${DAY_MONTH})`, "i");
const LEADING_TIME = /^(?:at )?\d{1,2}(?::\d{1,2}|\s*[ap](?:m|\. ?m)\b)/i;

// What a payload starts with when "9.30am::standup" or "at noon::lunch" was meant
// as a time that cannot be read, not as part of a command like "cargo test foo::bar".
const UNREAD_TIME = new RegExp(`^(?:\\S*::|\\d|[ap]\\. ?m\\b|(?:${WEEKDAY}|at|on|in|by|around|about|until|next|this|and|a|half|noon|midday|midnight|morning|afternoon|evening|night|tonight|sharp|am|pm)\\b)`, "i");

const ZONE_OFFSET = /(z|gmt|utc|[ecmp][sd]t|:\d{2}(?:\.\d+)?|[ap]m)\s*[+-](?:0?\d|1[0-4])(?::?[0-5]\d|:)?(?!\d)/gi;

// A payload that starts with a part of the time: "5 p.m. sync", "10:00 CET call".
// Only common zones, and in capitals when they can be a word ("est", "ist").
const LEADING_AM_PM = /^([ap])(?:m|\. ?m)\b/i;
const LEADING_ZONE = /^(?:[Uu][Tt][Cc]|[Gg][Mm][Tt]|[ECMP][SD]T|(?:CE|EE|WE)S?T|BST|IST|JST|KST|MSK|AK[SD]T|HST|AE[SD]T|AC[SD]T|AWST|NZ[SD]T)(?:[+-]\d{1,2}(?::?\d{2})?)?(?=[\s,;:]|$)|^[+-](?:\d:|(?:0\d|1[0-4]):?)[0-5]\d(?=[\s,;:]|$)/;

// "10:00 Europe/Madrid call". Date.parse reads no such name.
function startsWithZoneName(text) {
	const [name] = /^[a-z_]+(?:\/[\w+-]+)+(?=[\s,;:]|$)/i.exec(text) ?? [];
	try {
		return Boolean(name && new Intl.DateTimeFormat("en", { timeZone: name }));
	} catch {
		return false;
	}
}

// "22:00 2027-12-25 -05". No zone is 15 hours or more from UTC.
const TRAILING_OFFSET = /((?::\d|[ap]m\b).*\s)[+-](?:0?\d|1[0-4])(?::?[0-5]\d)?$/i;
// "10:00 -375". Date.parse reads any number there as an offset.
const TRAILING_NUMBER = /(?:(?::\d|[ap]m\b).*\s|:\d{2}|[ap]m)[+-]\d[\d:]*$/i;

const ZONE = /(?<![a-z])(?:z|utc|gmt|[ecmp][sd]t)(?![a-z])/gi;
const NAMED_ZONE = new RegExp(`${ZONE.source}(?: ?[+-](?:0?\\d|1[0-4])(?::?[0-5]\\d|:)?(?!\\d))?`, "gi");
// Date.parse skips a zone before the date, as in "UTC 2027-12-25 10:00".
const FIRST_ZONE = new RegExp(`^(?:(\\D*)${NAMED_ZONE.source}|[+-](?:0?\\d|1[0-4])(?::?[0-5]\\d)?),? `, "i");

const withoutZone = (text) => text.replace(ZONE_OFFSET, "$1").replace(TRAILING_OFFSET, "$1").replace(ZONE, " ");

// Year, month and day as written in a date that Date.parse accepts, or
// undefined when the text is not only a date.
function writtenDate(input) {
	// Date.prototype.toString adds the name of the zone in parentheses.
	const text = input.toLowerCase().replace(/(gmt[+-]\d{4}) \([^()]*\)$/, "$1");
	const words = text.match(/[a-z]+/g) ?? [];
	if (text.includes("(") || !words.every((word) => DATE_WORD.test(word))) return undefined;
	// Blank zone offsets and times, so that only the numbers of the date are left.
	const date = text
		.replace(ZONE_OFFSET, "$1")
		// In "10:00 2027-12-25 PM" the number before PM is the day.
		.replace(/:\d/.test(text) ? /\d{1,2}(?::\d{1,2})+(?:\.\d+)?/g : /(?<!\d)\d{1,2}\s*(?=[ap]m)/g, " ");
	let written;
	const month = MONTHS.findIndex((name) => words.some((word) => word.startsWith(name))) + 1;
	const yearMonth = /(?<!\d)(\d{4})-(\d{1,2})(?![-/.\d])/.exec(date);
	if (month) {
		const numbers = date.match(/\d+/g) ?? [];
		// The zone of git's "Sat Dec 25 22:00:00 2027 -0500".
		if (numbers.length > 2 && TRAILING_OFFSET.test(text) && /[+-]\d+$/.test(date)) numbers.pop();
		// Date.parse reads "2027-12-25 May" as May 12, and "Dec 25 2027 March" as March 25.
		const months = words.filter((word) => MONTHS.includes(word.slice(0, 3)));
		if (numbers.length > 2 || yearMonth || months.length > 1) return undefined;
		written = [numbers.find((number) => number.length === 4) ?? numbers[1], month, numbers.find((number) => number.length < 3) ?? (numbers.length > 1 ? undefined : 1)];
	} else {
		const yearFirst = /(?<!\d)(\d{4})([-/.]|,? )(\d{1,2})\2(\d{1,2})(?!\d)/.exec(date);
		const yearLast = /(?<!\d)(\d{1,2})([-/.]|,? )(\d{1,2})\2(\d{4}|(?<=[-/.])\d{2})(?!\d)/.exec(date);
		if (yearFirst) written = [yearFirst[1], yearFirst[3], yearFirst[4]];
		else if (yearLast) written = [yearLast[4], yearLast[1], yearLast[3]];
		else if (yearMonth) written = [yearMonth[1], yearMonth[2], date.replace(yearMonth[0], " ").match(/\d+/)?.[0] ?? 1];
		else return undefined;
	}
	const [year, ...rest] = written.map(Number);
	return [year < 50 ? year + 2000 : year, ...rest];
}

function parseAbsoluteMs(text) {
	// Go writes UTC as "+0000 UTC".
	let input = text.replace(/^(?:on|at) (?!\d{4}$)/i, "").replace(/ ?[+-]00:?00 (?=(?:utc|gmt|z)\b)/i, " ");
	const [zoneFirst, before = ""] = FIRST_ZONE.exec(input) ?? [];
	if (zoneFirst) {
		// It needs the minutes of a time before a zone.
		const rest = (before + input.slice(zoneFirst.length)).replace(/(?<![:.\d])(\d{1,2}) ?(?=[ap]m\b)/i, "$1:00 ");
		if (!/:\d/.test(rest) || withoutZone(rest) !== rest) return Number.NaN;
		input = `${rest} ${zoneFirst.slice(before.length).replace(/,? $/, "")}`;
	}
	// Date.parse reads bare ISO dates (YYYY, YYYY-MM, YYYY-MM-DD) as UTC
	// midnight; users mean their local midnight.
	const dateOnly = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(input);
	if (dateOnly) return localDateMs(Number(dateOnly[1]), Number(dateOnly[2] ?? 1), Number(dateOnly[3] ?? 1));
	// Outside ISO dates, Date.parse skips words it does not know and turns
	// February 30 into March 2, so "issue 4521" would be the year 4521.
	const date = writtenDate(input);
	if (!date) return Number.NaN;
	// It takes the last of two AM or PM or of two zones, and reads "-0500:" as 500
	// hours.
	if (/[ap]m\b.*[ap]m\b|[+-](?:0?\d|1[0-4])[0-5]\d:/i.test(input)) return Number.NaN;
	const named = input.replace(/ \([^()]*\)$/, "").match(NAMED_ZONE) ?? [];
	const unnamed = input.replace(NAMED_ZONE, " ").trim();
	const unzoned = unnamed.replace(ZONE_OFFSET, "$1");
	const rest = unzoned.replace(TRAILING_OFFSET, "$1").trim();
	const zones = named.length + Number(unzoned !== unnamed) + Number(rest !== unzoned);
	if (zones > 1 || TRAILING_NUMBER.test(rest)) return Number.NaN;
	// It also reads "-5" after a time as a zone, even in "10:00 Sept.-5 2027". So
	// without the zone, it must find the day that was written.
	const local = rest.replace(/[,;]/g, " ").replace(/(?<!\d)24:00/, "00:00").trim()
		.replace(/^\d{4}-\d{2}(?:-\d{2})?$/, "$& 00:00");
	// In UTC too, for a time that does not exist in the local zone.
	if (new Date(Date.parse(local)).setHours(0, 0, 0, 0) !== localDateMs(...date)
		&& (Number.isNaN(localDateMs(...date)) || new Date(Date.parse(`${local.replace(/T(?=\d)/i, " ")} UTC`)).setUTCHours(0, 0, 0, 0) !== Date.UTC(date[0], date[1] - 1, date[2]))) return Number.NaN;
	return Date.parse(input);
}

function parseWhen(text, nowValue = new Date()) {
	const now = asDate(nowValue);
	const input = compactSpaces(text);
	if (!input) throw new Error("Scheduled time is required");

	const durationMs = parseDurationMs(input);
	if (durationMs !== null) {
		return { dueAtMs: now.getTime() + durationMs, kind: "relative", normalized: input };
	}

	// "a.m.", "p.m" and "p. m." mean AM and PM.
	const readable = input.replace(/(?<![a-z.])([ap])\. ?m\b\.?/gi, "$1m");
	const clockMs = parseClockExpression(readable, now);
	if (clockMs !== null) {
		if (clockMs <= now.getTime()) throw new Error(`Scheduled time is in the past: ${input}`);
		return { dueAtMs: clockMs, kind: "clock", normalized: input };
	}

	const absoluteMs = parseAbsoluteMs(readable);
	if (!Number.isNaN(absoluteMs)) {
		if (absoluteMs <= now.getTime()) throw new Error(`Scheduled time is in the past: ${input}`);
		return { dueAtMs: absoluteMs, kind: "absolute", normalized: input };
	}

	throw new Error(`Could not parse scheduled time: ${input}`);
}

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

function getScheduleInput(input) {
	return compactSpaces(input.schedule ?? input.whenText ?? input.when ?? input.due ?? "");
}

function splitScheduleCommand(args, nowValue = new Date()) {
	const text = trimText(args);
	if (!text) throw new Error("Usage: /schedule [notify|prompt|shell|message] <when> <payload>");

	const parseLeft = (leftText) => {
		const tokens = compactSpaces(leftText).split(" ").filter(Boolean);
		let action = "notify";
		if (tokens.length > 0 && VALID_ACTIONS.has(tokens[0].toLowerCase())) action = tokens.shift().toLowerCase();

		let type = "once";
		if (tokens[0]?.toLowerCase() === "every") {
			type = "interval";
			tokens.shift();
		} else if (tokens.length > 0 && VALID_TYPES.has(tokens[0].toLowerCase())) {
			type = tokens.shift().toLowerCase();
		}

		const schedule = compactSpaces(tokens.join(" "));
		validateTaskSchedule(type, schedule, nowValue);
		return { action, type, schedule, whenText: schedule };
	};

	let separatorError;
	const separatorIndex = text.indexOf("::");
	if (separatorIndex >= 0) {
		const left = trimText(text.slice(0, separatorIndex));
		const payload = trimText(text.slice(separatorIndex + 2));
		if (!left || !payload) throw new Error("Usage with separator: /schedule [action] <when> :: <payload>");
		try {
			return { ...parseLeft(left), payload };
		} catch (error) {
			// "cargo test foo::bar" is payload, not a separator.
			if (!/\S::\S/.test(text.slice(separatorIndex - 1, separatorIndex + 3))) throw error;
			separatorError = error;
		}
	}

	const tokens = [...text.matchAll(/\S+/g)];
	let action = "notify";
	let restTokens = tokens;
	if (VALID_ACTIONS.has(tokens[0][0].toLowerCase())) {
		action = tokens[0][0].toLowerCase();
		restTokens = tokens.slice(1);
	}
	let type = "once";
	const typeToken = restTokens[0]?.[0].toLowerCase();
	if (typeToken === "every") type = "interval";
	else if (VALID_TYPES.has(typeToken)) type = typeToken;
	if (type !== "once" || typeToken === "once") restTokens = restTokens.slice(1);
	// Cron fields and payload words cannot be told apart reliably (e.g. "0 9 * * 1 2 builds").
	if (type === "cron") throw new Error("Cron schedules need a separator: /schedule [action] cron <expression> :: <payload>");

	const maxPrefix = Math.min(restTokens.length - 1, 10);
	let bestMatch = null;
	for (let i = 1; i <= maxPrefix; i++) {
		const schedule = restTokens.slice(0, i).map(([token]) => token).join(" ");
		const payload = text.slice(restTokens[i].index);
		// i stops one token short of the end, so the payload is never empty.
		try {
			validateTaskSchedule(type, schedule, nowValue);
			bestMatch = { action, type, schedule, whenText: schedule, payload };
		} catch {
			// Try a longer prefix.
		}
	}
	if (bestMatch) {
		const start = compactSpaces(bestMatch.payload);
		if (separatorError && UNREAD_TIME.test(start)) throw separatorError;
		const kind = type === "once" && parseWhen(bestMatch.schedule, nowValue).kind;
		if (kind === "clock" || kind === "absolute") {
			const hasTime = (kind === "clock" ? /\d/ : /:\d|\d\s*[ap]m\b/i).test(bestMatch.schedule);
			const [, meridiem] = LEADING_AM_PM.exec(start) ?? [];
			const [, hour] = /(?<!\d)(\d{1,2}):\d/.exec(bestMatch.schedule) ?? /^(?:tomorrow |today )?(?:at )?(\d{1,2})$/i.exec(bestMatch.schedule) ?? [];
			// "10:00 am, call" and "17:00 PM review" run at the right time anyway.
			const changesHour = meridiem && !/\d\s*[ap](?:m|\. ?m)\b/i.test(bestMatch.schedule)
				&& (/p/i.test(meridiem) ? Number(hour) < 12 : Number(hour) === 12);
			const unread = changesHour || (hasTime && (LEADING_ZONE.test(start) || startsWithZoneName(start)));
			if (unread) {
				throw new Error(`"${bestMatch.schedule}" is followed by ${start.split(" ")[0]}, which was not read as part of the time; put '::' before the payload, and write the time as in YYYY-MM-DD HH:MM`);
			}
		}
		const unshifted = start.replace(/^(?:[,;] )?(?:[+-]\d{1,2}(?::?\d{2})?,? )?/, "");
		// "10:00 Dec 25 pay rent" would otherwise fire at the next 10:00.
		const [date] = LEADING_DATE.exec(unshifted) ?? [];
		if (kind === "clock" && date) {
			throw new Error(`The time "${bestMatch.schedule}" is followed by the date ${date}; put '::' before the payload, and use YYYY-MM-DD for a date`);
		}
		// "2027 Feb 30 pay rent" would otherwise fire on February 1.
		const words = start.split(" ");
		const complete = /\d([-/.]|,? )\d{1,2}\1\d/.test(bestMatch.schedule);
		for (const more of kind === "absolute" && !complete ? [words.slice(0, 1), words.slice(0, 2)] : []) {
			if (!/^\d+$/.test(more.at(-1))) continue;
			const day = [bestMatch.schedule.replace(/^(?:on|at) /i, ""), ...more].join(" ");
			const written = writtenDate(day);
			// "Dec 2027 45 people" and "2027 13 45 dinner" name no day.
			const [, month, date] = written ?? [];
			const namesDay = month >= 1 && month <= 12 && (more.length === 2 || (date >= 1 && date <= 31));
			if (namesDay && Number.isNaN(localDateMs(...written))) {
				throw new Error(`"${day}" is not a day that exists; put '::' before the payload, and use YYYY-MM-DD for a date`);
			}
		}
		// "2027-12-25 at 10:00 pay rent" would otherwise fire at midnight.
		// In "Dec 2027 5 PM pay rent" the hour would otherwise be the day.
		const [hour] = (LEADING_AM_PM.test(start) && / (?:0?[1-9]|1[0-2])$/.exec(bestMatch.schedule)) || [];
		const [time] = hour ? [`${hour.trim()} ${words[0]}`] : LEADING_TIME.exec(unshifted) ?? [];
		if (time && (/^tomorrow$/i.test(bestMatch.schedule) || (kind === "absolute" && !/:\d|\d\s*[ap]m\b/i.test(bestMatch.schedule)))) {
			throw new Error(`The date "${hour ? bestMatch.schedule.slice(0, -hour.length) : bestMatch.schedule}" is followed by the time ${time}; put '::' before the payload, and write the time as in YYYY-MM-DD HH:MM`);
		}
		return bestMatch;
	}

	throw new Error("Could not split scheduled task. Try: /schedule prompt 5m summarize progress");
}

function generateId(nowValue = new Date()) {
	const now = asDate(nowValue);
	return `task_${now.getTime().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function createScheduledTask(input, nowValue = new Date(), idFn = generateId) {
	const now = asDate(nowValue);
	const action = normalizeAction(input.action);
	const type = normalizeType(input.type);
	const schedule = getScheduleInput(input);
	const validated = validateTaskSchedule(type, schedule, now);
	const enabled = input.enabled === undefined ? true : Boolean(input.enabled);
	const hasShellPrompt = Boolean(input.followUpPrompt || input.successPrompt || input.failurePrompt);
	if (input.stopOn !== undefined && action !== "shell") throw new Error("stopOn is only supported for shell scheduled tasks");
	validateQuiet(input.quiet);
	// null means "no override", which every action already has.
	if (input.quiet != null && action !== "shell") throw new Error("quiet is only supported for shell scheduled tasks");

	const task = {
		id: idFn(now),
		action,
		type,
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

function taskSummary(task) {
	const raw = compactSpaces(task.command ?? task.prompt ?? task.message);
	return raw.length > 100 ? `${raw.slice(0, 97)}...` : raw;
}

function isTerminal(task) {
	return task.status === "fired" || task.status === "cancelled" || task.status === "failed" || task.status === "expired";
}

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
		migrated.nextRun = migrated.enabled && !isTerminal(migrated) ? new Date(preservedNext).toISOString() : undefined;
		migrated.dueAt = new Date(preservedNext).toISOString();
	}

	if (action === "shell") {
		const hasShellPrompt = Boolean(task.followUpPrompt || task.successPrompt || task.failurePrompt);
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

function nextRunTime(task) {
	const time = Date.parse(task.nextRun ?? task.dueAt ?? "");
	return Number.isFinite(time) ? time : Number.POSITIVE_INFINITY;
}

function sortByNextRun(a, b) {
	return nextRunTime(a) - nextRunTime(b);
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
	return tasks
		.filter((task) => task.enabled !== false && !isTerminal(task))
		.slice()
		.sort(sortByNextRun);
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
		if (isTerminal(task) || task.status === "running" || !task.expiresAt || !Number.isFinite(Date.parse(task.expiresAt))) continue;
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

function dueTasks(tasks, nowValue = new Date()) {
	const now = asDate(nowValue).getTime();
	return pendingTasks(tasks).filter((task) => task.status === "pending" && canClaimTask(task, nowValue) && Date.parse(task.nextRun ?? task.dueAt) <= now);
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

function parseWidgetPreference(env = {}) {
	const raw = typeof env.PI_SCHEDULER_WIDGET === "string" ? env.PI_SCHEDULER_WIDGET.trim().toLowerCase() : "";
	if (raw === "collapsed") return { enabled: true, collapsed: true };
	if (raw === "expanded") return { enabled: true, collapsed: false };
	if (raw === "off") return { enabled: false, collapsed: false };
	return undefined;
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

function requestShellStop(task) {
	// Keep the request on the exact claim, including across disable/enable between refreshes.
	if (task.action === "shell" && task.runOwner?.attemptId) task.runOwner.stopRequested = true;
}

function cancelScheduledTask(tasks, idOrPrefix, nowValue = new Date()) {
	const now = asDate(nowValue);
	const task = findTask(tasks, idOrPrefix);
	if (!task) throw new Error(`Scheduled task not found: ${idOrPrefix}`);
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
	const task = findTask(tasks, idOrPrefix);
	if (!task) throw new Error(`Scheduled task not found: ${idOrPrefix}`);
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
	const task = findTask(tasks, idOrPrefix);
	if (!task) throw new Error(`Scheduled task not found: ${idOrPrefix}`);
	if (task.status === "expired") throw new Error(`Scheduled task ${task.id} is expired; renew expiresIn before enabling`);
	if (!canClaimTask(task, nowValue)) throw new Error(`Scheduled task ${task.id} is expired; renew expiresIn before enabling`);
	refuseSpentMaxRuns(task, task.maxRuns);
	// Already on. A new time would be read as a reschedule, and run it twice.
	if (task.type === "once" && task.status === "running" && task.enabled !== false) return task;
	if (task.status === "cancelled" || task.status === "failed" || task.status === "fired") task.status = "pending";
	delete task.stopReason;
	task.enabled = true;
	const validated = validateTaskSchedule(task.type ?? "once", task.schedule ?? task.whenText ?? task.dueAt, nowValue);
	task.type = validated.type;
	task.schedule = validated.schedule;
	if (validated.intervalMs !== undefined) task.intervalMs = validated.intervalMs;
	if (task.backoff) task.backoff = normalizeBackoff(task.backoff, validated.intervalMs, nowValue);
	if (task.backoff) task.backoff.currentIntervalMs = validated.intervalMs;
	task.nextRun = validated.nextRun;
	task.dueAt = validated.dueAt;
	return task;
}

function removeScheduledTask(tasks, idOrPrefix) {
	const task = findTask(tasks, idOrPrefix);
	if (!task) throw new Error(`Scheduled task not found: ${idOrPrefix}`);
	const index = tasks.indexOf(task);
	if (index >= 0) tasks.splice(index, 1);
	return task;
}

function updateScheduledTask(tasks, idOrPrefix, updates = {}, nowValue = new Date()) {
	const task = findTask(tasks, idOrPrefix);
	if (!task) throw new Error(`Scheduled task not found: ${idOrPrefix}`);
	const scheduleChanged = updates.schedule !== undefined || updates.when !== undefined || updates.whenText !== undefined || updates.type !== undefined;
	const resetBackoff = scheduleChanged || updates.backoff !== undefined || updates.enabled === true;
	let nextBackoff = task.backoff;
	if (resetBackoff) {
		const nextType = updates.type !== undefined ? normalizeType(updates.type) : task.type;
		const nextSchedule = updates.schedule ?? updates.whenText ?? updates.when ?? task.schedule;
		const validated = validateTaskSchedule(nextType, nextSchedule, nowValue);
		const input = updates.backoff !== undefined ? updates.backoff : task.backoff;
		if (input != null && typeof input !== "object") throw new Error("backoff must be an object");
		nextBackoff = input == null ? undefined : normalizeBackoff({ ...input, currentIntervalMs: undefined }, validated.intervalMs, nowValue);
	}
	const renewed = updates.expiresIn !== undefined;
	const newExpiry = renewed && updates.expiresIn !== null ? expiryAtFromInput(updates.expiresIn, nowValue) : undefined;
	if (updates.enabled === true && !renewed && (task.status === "expired" || !canClaimTask(task, nowValue))) {
		throw new Error(`Scheduled task ${task.id} is expired; renew expiresIn before enabling`);
	}

	const willRun = updates.enabled ?? ((renewed && task.status === "expired") || (task.enabled !== false && !isTerminal(task)));
	if (willRun && (updates.maxRuns !== undefined || updates.enabled === true || renewed)) {
		refuseSpentMaxRuns(task, updates.maxRuns !== undefined ? normalizeMaxRuns(updates.maxRuns) : task.maxRuns);
	}

	const nextAction = updates.action !== undefined ? normalizeAction(updates.action) : task.action;
	if (updates.stopOn !== undefined && nextAction !== "shell") throw new Error("stopOn is only supported for shell scheduled tasks");
	validateQuiet(updates.quiet);
	if (updates.quiet != null && nextAction !== "shell") throw new Error("quiet is only supported for shell scheduled tasks");
	const payloadField = PAYLOAD_FIELDS[nextAction];
	const payload = updates[payloadField] !== undefined ? updates[payloadField] : task[payloadField];
	if ((updates.action !== undefined || updates[payloadField] !== undefined) && !trimText(payload)) {
		throw new Error(`${payloadField} is required for ${nextAction} scheduled tasks`);
	}
	if (nextAction !== task.action) task.executionRevision = randomUUID();
	if (updates.action !== undefined) task.action = nextAction;
	if (updates.type !== undefined) task.type = normalizeType(updates.type);
	if (updates.scope !== undefined) task.scope = normalizeScope(updates.scope);
	if (updates.enabled === false) {
		requestShellStop(task);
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
	if (updates.name !== undefined) task.name = compactSpaces(updates.name);
	if (updates.title !== undefined) task.title = compactSpaces(updates.title);
	if (updates.description !== undefined) task.description = compactSpaces(updates.description);
	if (updates.maxRuns !== undefined) task.maxRuns = normalizeMaxRuns(updates.maxRuns);
	const scopeCwd = updates.scopeCwd ?? task.scopeCwd ?? task.cwd;
	if (updates.cwd !== undefined) {
		const cwd = String(updates.cwd);
		if (cwd !== task.cwd) {
			task.executionRevision = randomUUID();
			delete task.lastResultFingerprint;
			delete task.wakeOnChangeKey;
			task.wakeOnChangeRevision = randomUUID();
		}
		task.cwd = cwd;
	}
	setScopeCwd(task, scopeCwd);
	if (updates.sessionFile === null) delete task.sessionFile;
	else if (updates.sessionFile !== undefined) task.sessionFile = String(updates.sessionFile);
	if (updates.timeoutMs !== undefined) task.timeoutMs = validateTimeoutMs(updates.timeoutMs);
	if (resetBackoff) {
		if (nextBackoff === undefined) delete task.backoff;
		else task.backoff = nextBackoff;
	}
	if (updates.followUpPrompt !== undefined) task.followUpPrompt = trimText(updates.followUpPrompt) || undefined;
	if (updates.successPrompt !== undefined) task.successPrompt = trimText(updates.successPrompt) || undefined;
	if (updates.failurePrompt !== undefined) task.failurePrompt = trimText(updates.failurePrompt) || undefined;
	if (updates.wakeOn !== undefined) {
		const wakeOn = normalizeWakeOn(updates.wakeOn, true);
		if (wakeOn === "change" && task.wakeOn !== "change") {
			delete task.lastResultFingerprint;
			delete task.wakeOnChangeKey;
			task.wakeOnChangeRevision = randomUUID();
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
			delete task.lastResultFingerprint;
			delete task.wakeOnChangeKey;
			task.wakeOnChangeRevision = randomUUID();
		}
		task.command = command;
	}
	if (updates.triggerTurn !== undefined) task.triggerTurn = Boolean(updates.triggerTurn);

	if (scheduleChanged || (task.type === "interval" && updates.backoff !== undefined) || (updates.enabled === true && task.backoff)) {
		const schedule = compactSpaces(updates.schedule ?? updates.whenText ?? updates.when ?? task.schedule ?? task.whenText ?? "");
		const validated = validateTaskSchedule(task.type ?? "once", schedule, nowValue);
		task.type = validated.type;
		task.schedule = validated.schedule;
		task.whenText = schedule;
		task.dueAt = validated.dueAt;
		task.nextRun = task.enabled === false ? undefined : validated.nextRun;
		if (validated.intervalMs !== undefined) task.intervalMs = validated.intervalMs;
		else delete task.intervalMs;
	}

	if (task.enabled !== false && !isTerminal(task) && !task.nextRun) {
		const validated = validateTaskSchedule(task.type ?? "once", task.schedule ?? task.whenText, nowValue);
		task.nextRun = validated.nextRun;
		task.dueAt = validated.dueAt;
	}
	return task;
}

function markScheduledTaskRunning(tasks, idOrPrefix, nowValue = new Date(), options = {}) {
	const now = asDate(nowValue);
	const task = findTask(tasks, idOrPrefix);
	if (!task) throw new Error(`Scheduled task not found: ${idOrPrefix}`);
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

function finishTaskAfterRun(task, now, ok, result) {
	const remainDisabled = task.enabled === false;
	// A one-shot starts when it is due, so a later time was set while it ran.
	const rescheduled = task.type === "once" && !remainDisabled && Date.parse(task.nextRun) > Date.parse(task.startedAt);
	appendRunHistory(task, now, result, result?.interrupted ? "interrupted" : (ok ? "success" : "error"));
	delete task.interruptedRun;
	delete task.startedAt;
	delete task.runAttemptId;
	delete task.runOwner;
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
	delete task.runOwner;
	delete task.startedAt;
	delete task.runAttemptId;
	delete task.interruptedRun;
	if (task.status === "running") task.status = "pending";
	if (task.lastStatus === "running") delete task.lastStatus;
	return task;
}

function markScheduledTaskCompleted(tasks, idOrPrefix, nowValue = new Date(), result, options = {}) {
	const now = asDate(nowValue);
	const task = findTask(tasks, idOrPrefix);
	if (!task) throw new Error(`Scheduled task not found: ${idOrPrefix}`);
	if (task.runOwner?.stopRequested === true) return finishStoppedShellAttempt(task, now, result);
	if (task.status === "cancelled") {
		appendRunHistory(task, now, result, "cancelled");
		delete task.runOwner;
		delete task.startedAt;
		delete task.runAttemptId;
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
	const task = findTask(tasks, idOrPrefix);
	if (!task) throw new Error(`Scheduled task not found: ${idOrPrefix}`);
	if (task.runOwner?.stopRequested === true) return finishStoppedShellAttempt(task, asDate(nowValue));
	if (task.status === "cancelled") {
		appendRunHistory(task, asDate(nowValue), {error: error instanceof Error ? error.message : String(error), wakeReason: "execution-error", wakeDisposition: "not-requested"}, "cancelled");
		delete task.runOwner;
		delete task.startedAt;
		delete task.runAttemptId;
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
			delete task.runOwner;
			delete task.startedAt;
			delete task.runAttemptId;
			continue;
		}
		const attemptId = task.runAttemptId ?? task.runOwner?.attemptId ?? (task.startedAt ? `legacy-${task.startedAt}` : undefined);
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

function shellResultOk(result) {
	if (typeof result?.ok === "boolean") return result.ok;
	if (typeof result?.code === "number") return result.code === 0 && result.killed !== true;
	return true;
}

// Hash the complete command result before any UI/state output truncation. JSON
// framing keeps stdout/stderr and status values unambiguous.
function shellResultFingerprint(result) {
	if (typeof result?.wakeOnChangeFingerprint === "string") return result.wakeOnChangeFingerprint;
	return createHash("sha256")
		.update(JSON.stringify([
			String(result?.stdout ?? ""),
			String(result?.stderr ?? ""),
			result?.code ?? null,
			Boolean(result?.killed),
		]))
		.digest("hex");
}

function hasShellFollowUpPrompt(task) {
	return Boolean(task.followUpPrompt || task.successPrompt || task.failurePrompt);
}

function validateQuiet(value) {
	if (value != null && typeof value !== "boolean") throw new Error(`quiet must be true, false or null; got ${JSON.stringify(value)}`);
}

function isShellTaskQuiet(task) {
	if (typeof task.quiet === "boolean") return task.quiet;
	// A one-shot reports once, so its notice cannot pile up; keep it unless asked.
	if (task.type === "once") return false;
	return normalizeWakeOn(task.wakeOn, hasShellFollowUpPrompt(task)) !== "always";
}

// For a quiet run that does not wake the agent: a UI-only notice when the
// outcome differs from the last run that finished, so a watch that breaks or
// recovers stays visible without adding anything to the session.
function quietShellOutcomeNotice(task, result) {
	const failed = result?.ok === false;
	const previous = (task.history ?? []).findLast((run) => run.outcome?.status === "success" || run.outcome?.status === "error");
	const previousFailed = previous ? previous.outcome.status === "error" : false;
	if (failed === previousFailed) return undefined;
	const label = task.name || task.title || task.id;
	if (!failed) return { level: "info", message: `Scheduled command ${label} is passing again: ${compactSpaces(task.command)}` };
	const how = result.killed === true ? "timed out/killed"
		: Number.isSafeInteger(result.code) ? `exit code ${result.code}` : "no exit code";
	return {
		level: task.wakeOn === "success" ? "info" : "warning",
		message: `Scheduled command ${label} started failing (${how}): ${compactSpaces(task.command)}`,
	};
}

function shouldWakeForShellResult(task, result) {
	if (!hasShellFollowUpPrompt(task) && !task.wakeOn) return false;
	const wakeOn = normalizeWakeOn(task.wakeOn, hasShellFollowUpPrompt(task));
	const ok = shellResultOk(result);
	if (wakeOn === "never") return false;
	if (wakeOn === "always") return true;
	if (wakeOn === "success") return ok;
	if (wakeOn === "failure") return !ok;
	// normalizeWakeOn only returns the policies above and "change".
	const fingerprint = shellResultFingerprint(result);
	const key = `${task.command ?? ""}\0${task.cwd ?? result.cwd ?? ""}`;
	return task.wakeOnChangeKey === key && task.lastResultFingerprint !== undefined
		&& task.lastResultFingerprint !== fingerprint;
}

function shouldWakeForInterruptedShell(task) {
	// No command result was obtained; in particular this cannot establish a change.
	return task.wakeOn !== "change" && shouldWakeForShellResult(task, { ok: false });
}

function selectShellFollowUpPrompt(task, result) {
	const ok = shellResultOk(result);
	if (ok && task.successPrompt) return task.successPrompt;
	if (!ok && task.failurePrompt) return task.failurePrompt;
	if (task.followUpPrompt) return task.followUpPrompt;
	if (task.wakeOn && task.wakeOn !== "never") return "Review this scheduled shell command result and decide next steps.";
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
	return tasks.map((task) => ({ ...task, nextRun: displayedNextRun(task, nowValue) })).sort(sortByNextRun);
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
	const list = withDisplayedNextRun(options.includeAll ? tasks : pendingTasks(tasks), nowValue);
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
