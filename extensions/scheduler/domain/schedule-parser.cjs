const { SECOND, MINUTE, HOUR, DAY, WEEK, asDate } = require("./time.cjs");
const { compactSpaces } = require("./text.cjs");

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

const ZONE_OFFSET = /(z|gmt|utc|[ecmp][sd]t|:\d{2}(?:\.\d+)?|[ap]m)\s*[+-](?:0?\d|1[0-4])(?::?[0-5]\d|:)?(?!\d)/gi;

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

module.exports = { parseDurationMs, localDateMs, MONTH, WEEKDAY, writtenDate, parseWhen };
