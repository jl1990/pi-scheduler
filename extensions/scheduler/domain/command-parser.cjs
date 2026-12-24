const { compactSpaces, trimText } = require("./text.cjs");
const { localDateMs, MONTH, WEEKDAY, writtenDate, parseWhen } = require("./schedule-parser.cjs");
const { VALID_ACTIONS, VALID_TYPES, validateTaskSchedule } = require("./task-validation.cjs");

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

module.exports = { splitScheduleCommand };
