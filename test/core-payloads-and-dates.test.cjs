"use strict";

// Payload text must reach the command or the agent as written, and a time the
// scheduler cannot read must be refused instead of read as another date.

const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../extensions/scheduler/scheduler-core.cjs");

const { DAY, MINUTE } = core;
const NOW = new Date(2026, 6, 5, 12, 0, 0);
const at = (ms) => new Date(NOW.getTime() + ms);
const make = (input) => core.createScheduledTask({ schedule: "5m", ...input }, NOW, () => "task_a");
const local = (...parts) => new Date(...parts).getTime();

const SCRIPT = "# check the build\nif true; then\n  echo 'a  b'\nfi";

test("commands, prompts and messages keep their line breaks and spacing", () => {
	const shell = make({ action: "shell", command: `\n${SCRIPT}\n`, followUpPrompt: "- one\n- two", successPrompt: "ok\n  fine", failurePrompt: "a\n\nb" });
	assert.equal(shell.command, SCRIPT);
	assert.deepEqual([shell.followUpPrompt, shell.successPrompt, shell.failurePrompt], ["- one\n- two", "ok\n  fine", "a\n\nb"]);
	assert.equal(make({ action: "prompt", prompt: "Do:\n- one" }).prompt, "Do:\n- one");
	assert.equal(make({ action: "notify", message: "one\ntwo" }).message, "one\ntwo");
	assert.equal(make({ action: "message", message: "one\ntwo" }).message, "one\ntwo");
});

test("updates keep line breaks and spacing too", () => {
	const tasks = [make({ action: "shell", command: "x" })];
	core.updateScheduledTask(tasks, "task_a", { command: ` ${SCRIPT} `, followUpPrompt: "a\nb", successPrompt: "c\nd", failurePrompt: "e\nf" }, NOW);
	assert.equal(tasks[0].command, SCRIPT);
	assert.deepEqual([tasks[0].followUpPrompt, tasks[0].successPrompt, tasks[0].failurePrompt], ["a\nb", "c\nd", "e\nf"]);
	core.updateScheduledTask(tasks, "task_a", { action: "prompt", prompt: "g\nh" }, NOW);
	assert.equal(tasks[0].prompt, "g\nh");
	core.updateScheduledTask(tasks, "task_a", { action: "message", message: "i\nj" }, NOW);
	assert.equal(tasks[0].message, "i\nj");
});

test("one-line displays collapse a multi-line payload", () => {
	const task = make({ action: "shell", command: "echo a\n\n  echo b" });
	assert.equal(core.taskSummary(task), "echo a echo b");
	assert.equal(core.formatTaskLine(task, NOW).split("\n").length, 1);
	assert.equal(core.quietShellOutcomeNotice(task, { ok: false, code: 1 }).message.split("\n").length, 1);
	assert.equal(core.quietShellOutcomeNotice({ ...task, history: [{ outcome: { status: "error" } }] }, { ok: true }).message.split("\n").length, 1);
});

test("/schedule keeps the payload as typed, with and without '::'", () => {
	assert.equal(core.splitScheduleCommand(`shell  5m :: ${SCRIPT}`, NOW).payload, SCRIPT);
	assert.equal(core.splitScheduleCommand(`shell every  5m\n${SCRIPT}`, NOW).payload, SCRIPT);
	assert.equal(core.splitScheduleCommand("tomorrow  at 9am  buy  milk", NOW).payload, "buy  milk");
});

test("'::' inside the payload does not break the form without a separator", () => {
	const parsed = core.splitScheduleCommand("shell 5m cargo test foo::bar", NOW);
	assert.deepEqual([parsed.schedule, parsed.payload], ["5m", "cargo test foo::bar"]);
	assert.equal(core.splitScheduleCommand("5m::ping a::b", NOW).payload, "ping a::b");
	// A free-standing '::' is a separator, so a bad schedule before it is still an error.
	assert.throws(() => core.splitScheduleCommand("5m check :: this", NOW), /Could not parse scheduled time: 5m check/);
	assert.throws(() => core.splitScheduleCommand("cron 0 9 * * 1 cargo test foo::bar", NOW), /Cron schedules need a separator/);
});

test("payload words and numbers are not read as part of the date", () => {
	const cases = [
		["10:00 4521 is the ticket", "10:00", "4521 is the ticket"],
		["tomorrow 4521 is the ticket", "tomorrow", "4521 is the ticket"],
		["10:00 2027-12-25 pay rent", "10:00 2027-12-25", "pay rent"],
		["10:00 AM 2027/12/25 pay rent", "10:00 AM 2027/12/25", "pay rent"],
		["at 10:00 2027-12-25 pay rent", "at 10:00 2027-12-25", "pay rent"],
		["10:00 12 25 2027 pay rent", "10:00 12 25 2027", "pay rent"],
		["2027 12 25 pay rent", "2027 12 25", "pay rent"],
		["2027-12 10:00 pay rent", "2027-12 10:00", "pay rent"],
		["Dec 25 2027 (party) buy food", "Dec 25 2027", "(party) buy food"],
		["5m review PR 4521 now", "5m", "review PR 4521 now"],
	];
	for (const [input, schedule, payload] of cases) {
		const parsed = core.splitScheduleCommand(input, NOW);
		assert.deepEqual([parsed.schedule, parsed.payload], [schedule, payload], input);
	}
	assert.throws(() => core.splitScheduleCommand("review PR 4521 now", NOW), /Could not split/);
});

test("words that are not part of a date are refused instead of ignored", () => {
	for (const text of ["issue 4521", "end of march 2027", "last friday of march 2027", "tomorrow 4521", "at 9:00 2027", "10:00 2027", "mayhem 5 2027", "Dec 25 2027 (party)", "march", "at 4521", "on friday", "2027-12/25"]) {
		assert.throws(() => core.parseWhen(text, NOW), /Could not parse scheduled time/, text);
	}
});

test("a day that the month does not have is refused in every date format", () => {
	for (const text of ["2027-02-30T09:00", "2027-02-30T09:00:00Z", "2027-04-31 10:00", "2027/02/30", "2027-2-30", "2/30/2027", "4-31-2027 10:00", "Feb 30 2027", "29 February 2027 10:00", "Apr 31, 2027 23:30 GMT", "10:00 2027-02-30", "10:00 UTC+1 Feb 30 2027", "10:00 +0100 Feb 30 2027", "10:00 AM -5 Feb 30 2027", "10:00 EST-5 Feb 30 2027", "10 am Feb 30 2027", "2027 2 30", "2 30 2027", "2027-13 10:00"]) {
		assert.throws(() => core.parseWhen(text, NOW), /Could not parse scheduled time/, text);
	}
});

test("real dates keep working in the formats accepted before", () => {
	const cases = {
		"2027-12-25T10:00": local(2027, 11, 25, 10),
		"2027-12-25 10:00": local(2027, 11, 25, 10),
		"2027-12-25T10:00:00.500": local(2027, 11, 25, 10, 0, 0, 500),
		"2027-12-31T23:30:00Z": Date.UTC(2027, 11, 31, 23, 30),
		"2027-12-31T23:30:00-05:00": Date.UTC(2028, 0, 1, 4, 30),
		"2027-1-5": local(2027, 0, 5),
		"2027/02/28": local(2027, 1, 28),
		"12/25/2027 9:00 PM": local(2027, 11, 25, 21),
		"Dec 25, 2027 10:00": local(2027, 11, 25, 10),
		"25 december 2027": local(2027, 11, 25),
		"10:00 Dec 25 2027": local(2027, 11, 25, 10),
		"12/25/27": local(2027, 11, 25),
		"Dec 25 27": local(2027, 11, 25),
		"25-Dec-2027": local(2027, 11, 25),
		"2027-12-25 10:00 GMT-5": Date.UTC(2027, 11, 25, 15),
		"Feb 29 2028": local(2028, 1, 29),
		"Sept 3 2027": local(2027, 8, 3),
		"March 2027": local(2027, 2, 1),
		"Sat, 25 Dec 2027 10:00:00 GMT": Date.UTC(2027, 11, 25, 10),
		"Dec 25 2027 10:00 GMT+0200": Date.UTC(2027, 11, 25, 8),
		"Dec 25 2027 10:00 EST": Date.UTC(2027, 11, 25, 15),
		"10:00 2027-12-25": local(2027, 11, 25, 10),
		"Sat 2027-12-25 10:00": local(2027, 11, 25, 10),
		"9:30 AM 2027/12/25": local(2027, 11, 25, 9, 30),
		"at 10:00 2027-12-25": local(2027, 11, 25, 10),
		"on Dec 25 2027": local(2027, 11, 25),
		"on 2027-12-25": local(2027, 11, 25),
		"at 2027-12-25T10:00:00Z": Date.UTC(2027, 11, 25, 10),
		"2027 12 25 10:00": local(2027, 11, 25, 10),
		"12 25 2027": local(2027, 11, 25),
		"2027-12 10:00": local(2027, 11, 1, 10),
		"Wed, 22 Dec 2027": local(2027, 11, 22),
		"Weds Dec 22 2027": local(2027, 11, 22),
		"Tue Feb 29 10:00:00 +0100 2028": Date.UTC(2028, 1, 29, 9),
		"10:00 GMT+0200 Feb 29 2028": Date.UTC(2028, 1, 29, 8),
		"10:00 +0100 Feb 29 28": Date.UTC(2028, 1, 29, 9),
		"Sat Dec 25 2027 10:00:00 GMT+0100 (Central European Standard Time)": Date.UTC(2027, 11, 25, 9),
		"12/25/49": local(2049, 11, 25),
	};
	for (const [text, expected] of Object.entries(cases)) assert.equal(core.parseWhen(text, NOW).dueAtMs, expected, text);
});

test("tomorrow is the same clock time on the next day, also when the clocks change", (t) => {
	const zone = process.env.TZ;
	t.after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
	process.env.TZ = "Europe/Madrid";
	const before = new Date(2027, 2, 27, 12, 0);
	assert.equal(core.parseWhen("tomorrow", before).dueAtMs, local(2027, 2, 28, 12));
	assert.notEqual(core.parseWhen("tomorrow", before).dueAtMs, before.getTime() + DAY);
});

test("an update that would leave the task without its payload is refused and changes nothing", () => {
	for (const [action, field] of [["shell", "command"], ["prompt", "prompt"], ["notify", "message"], ["message", "message"]]) {
		const tasks = [make({ action, [field]: "x" })];
		const before = structuredClone(tasks);
		for (const blank of [" \n ", null]) {
			assert.throws(() => core.updateScheduledTask(tasks, "task_a", { [field]: blank }, NOW), new RegExp(`${field} is required for ${action} scheduled tasks`));
		}
		assert.deepEqual(tasks, before);
	}
	const tasks = [make({ action: "notify", message: "x" })];
	assert.throws(() => core.updateScheduledTask(tasks, "task_a", { action: "shell" }, NOW), /command is required for shell scheduled tasks/);
	assert.equal(core.updateScheduledTask(tasks, "task_a", { action: "message" }, NOW).action, "message");
	const legacy = [{ ...make({ action: "notify", message: "x" }), message: "" }];
	assert.equal(core.updateScheduledTask(legacy, "task_a", { name: "renamed" }, NOW).name, "renamed", "other updates still work");
});

test("a timeout longer than a timer can hold is refused, and shortened in saved state", () => {
	const max = 2_147_483_647;
	assert.equal(make({ action: "shell", command: "x", timeoutMs: max }).timeoutMs, max);
	assert.throws(() => make({ action: "shell", command: "x", timeoutMs: max + 1 }), /timeoutMs must be at most 2147483647/);
	const tasks = [make({ action: "shell", command: "x" })];
	assert.throws(() => core.updateScheduledTask(tasks, "task_a", { timeoutMs: max + 1 }, NOW), /timeoutMs must be at most 2147483647/);
	assert.equal(core.normalizeTask({ ...tasks[0], timeoutMs: 30 * DAY }, NOW).timeoutMs, max);
	assert.equal(core.normalizeTask({ ...tasks[0], timeoutMs: MINUTE }, NOW).timeoutMs, MINUTE);
	assert.equal("timeoutMs" in core.normalizeTask(tasks[0], NOW), false);
});

test("a time followed by a date it does not include needs a separator", () => {
	for (const text of ["tomorrow 2027-12-25 pay rent", "tomorrow 10:00 2027/12/25 pay rent", "10:00 2027-02-30 pay rent", "10:00 25/12/2027 pay rent", "prompt at 9am 25.12.2027 pay rent"]) {
		assert.throws(() => core.splitScheduleCommand(text, NOW), /is followed by the date .*; put '::' before the payload/, text);
	}
	assert.equal(core.splitScheduleCommand("tomorrow :: 2027-12-25 is the deadline", NOW).payload, "2027-12-25 is the deadline");
	assert.equal(core.splitScheduleCommand("5m 2027-12-25 report", NOW).payload, "2027-12-25 report");
	assert.equal(core.splitScheduleCommand("2027-12-25 2028-01-01 is the deadline", NOW).payload, "2028-01-01 is the deadline");
	assert.equal(core.splitScheduleCommand("tomorrow 10.0.0.1 ping", NOW).payload, "10.0.0.1 ping");
	assert.equal(core.splitScheduleCommand("every 5m 2027-12-25 report", NOW).payload, "2027-12-25 report");
});

test("a month name in the payload does not change a date written in numbers", () => {
	for (const [input, schedule, payload] of [
		["prompt 2027-12-25 10:00 May I call you", "2027-12-25 10:00", "May I call you"],
		["2027-12-25 10:00 March on", "2027-12-25 10:00", "March on"],
		["2027-12-25 May be late", "2027-12-25", "May be late"],
		["2027-12 May I go", "2027-12", "May I go"],
		["12/25/2027 dec report", "12/25/2027", "dec report"],
		["Dec 25 2027 5 dogs", "Dec 25 2027", "5 dogs"],
		["2027-03-01 March report", "2027-03-01", "March report"],
		["Dec 25 2027 March plan", "Dec 25 2027", "March plan"],
		["Dec 25 2027 10:00 5 dogs", "Dec 25 2027 10:00", "5 dogs"],
	]) {
		const parsed = core.splitScheduleCommand(input, NOW);
		assert.deepEqual([parsed.schedule, parsed.payload], [schedule, payload], input);
	}
	for (const text of ["2027 12 May", "2027-12-May", "12-May-2027", "May 12, 2027 10:00"]) assert.equal(new Date(core.parseWhen(text, NOW).dueAtMs).getDate(), 12, text);
});

test("a time and a date that do not form one schedule need a separator", () => {
	for (const text of ["10:00 Feb 30 2027 pay rent", "10:00 30 Feb 2027 pay rent", "10:00 Dec 25 pay rent", "9am 25 december pay rent", "tomorrow Dec 25 2027 pay rent", "10:00 Dec 25, 2020 pay rent", "10:00 on 2027-12-25 pay rent", "10:00 on Dec 25 pay rent", "9am 25/12/27 pay rent", "9am Saturday Dec 25 2027 pay rent", "9am Sat, 2027-12-25 pay rent", "10:00 25th December 2027 pay rent", "10:00 Dec 25th pay rent",
		"10:00 Feb  30 2027 pay rent", "10:00 on\t2027-12-25 pay rent", "10:00  Sat,  Dec  25 pay rent", "10:00 30-Feb-2027 pay rent", "10:00 30/Feb/2027 pay rent", "10:00 Feb-30-2027 pay rent", "10:00 2027-Feb-30 pay rent", "10:00 30Feb2027 pay rent", "10:00 30Feb 2027 pay rent", "10:00 Feb30 2027 pay rent", "10:00 Feb-30, 2027 pay rent", "10:00 the 25/12/2027 pay rent", "10:00 on the 25th of December pay rent"]) {
		assert.throws(() => core.splitScheduleCommand(text, NOW), /is followed by the date .*; put '::' before the payload/, text);
	}
	for (const text of ["2027-12-25 at 10:00 pay rent", "Dec 25 2027 at 9am pay rent", "2027-12-25 10am pay rent", "2027-12-25 at  10:00 pay rent", "2027-12-25 at\n10:00 pay rent", "2027-12-25  10 am pay rent"]) {
		assert.throws(() => core.splitScheduleCommand(text, NOW), /is followed by the time (?:at )?\d.*; put '::' before the payload/, text);
	}
	for (const [text, payload] of [["10:00 may I call", "may I call"], ["10:00 march to the office", "march to the office"], ["2027-12-25 at 5 Main Street", "at 5 Main Street"], ["2027-12-25 10:00 at 11:00 leave", "at 11:00 leave"], ["10:00 decide 5 things", "decide 5 things"], ["10:00 10.0.10.1 ping", "10.0.10.1 ping"], ["10:00 on call", "on call"],
		...["dec2bin 255", "MAR-12 review", "MAR-12345 review", "SEP-123456 fix", "dec12345 x", "MAY-3 fix ticket", "apr-1-release deploy", "nov1release", "feb29.sh", "5-dec.txt open", "2/dec/file cat", "Jan/2 folder", "version-2027-dec"].map((payload) => [`10:00 ${payload}`, payload]),
		 ["10:00 on  the  way", "on  the  way"], ["10:00 5 mayors  meet", "5 mayors  meet"], ["10:00 2 decks\n\tand 3", "2 decks\n\tand 3"], ["10:00 the 5 marchers", "the 5 marchers"], ["2027-12-25 at  5 Main  Street", "at  5 Main  Street"], ["10:00 Monday meeting", "Monday meeting"]]) {
		assert.equal(core.splitScheduleCommand(text, NOW).payload, payload);
	}
});

test("'::' without spaces after a time that cannot be read is an error, not a shorter time", () => {
	for (const text of ["prompt tomorrow 9.30am::standup", "in 2h sharp::call", "tomorrow noon::lunch", "tomorrow at noon::lunch", "tomorrow 9.30 am::standup", "Dec 25 2027 noon::open presents", "every 5m sharp::call", "tomorrow in the morning::standup", "in 2h and a half::standup", "prompt tomorrow 5 p.m. standup::notes", "10:00 Friday standup::x"]) {
		assert.throws(() => core.splitScheduleCommand(text, NOW), /Could not parse|Invalid|must/, text);
	}
	for (const [text, payload] of [["shell 5m cargo test foo::bar", "cargo test foo::bar"], ["shell tomorrow 9am cargo test noon::bar", "cargo test noon::bar"], ["shell every 5m echo 9am::x", "echo 9am::x"]]) {
		assert.equal(core.splitScheduleCommand(text, NOW).payload, payload);
	}
});

test("a day that does not exist is not cut to a shorter date", () => {
	for (const text of ["2027 Feb 29 pay rent", "2027 February 30 pay rent", "2027, April 31 pay rent", "2027 04 31 pay rent", "2027 2 29 pay rent", "on 2027 Feb 30 pay rent", "10:00 2027 Feb 30 pay rent", "Feb 2027 30 pay rent"]) {
		assert.throws(() => core.splitScheduleCommand(text, NOW), /is not a day that exists; .*YYYY-MM-DD/, text);
	}
	for (const [text, schedule] of [["2027 Feb 28 pay rent", "2027 Feb 28"], ["2027 04 30 pay rent", "2027 04 30"], ["Feb 2027 pay rent", "Feb 2027"], ["2027-12-25 10:00 30 people", "2027-12-25 10:00"], ["Dec 25 2027 30 people", "Dec 25 2027"], ["Feb 2027 PM review", "Feb 2027"], ["April 2027 am standup", "April 2027"], ["2027 Feb #30 ticket", "2027 Feb"], ["Feb 2027 30% discount", "Feb 2027"], ["12/25/2027 2 30 minute break", "12/25/2027"], ["12 25 2027 2 30 minute calls", "12 25 2027"], ["12, 25, 2027 2 30 minute calls", "12, 25, 2027"], ["Dec 2027 45 people", "Dec 2027"], ["Feb 2027 0 bugs", "Feb 2027"], ["2027 13 45 dinner", "2027"]]) {
		assert.equal(core.splitScheduleCommand(text, NOW).schedule, schedule);
	}
});

test("the history shows why Pi refused a wake", () => {
	const task = core.createScheduledTask({ action: "shell", command: "check", type: "interval", schedule: "5m" }, NOW);
	task.history = [{ attemptId: "a", completedAt: NOW.toISOString(), durationMs: 1, outcome: { status: "success", exitCode: 0 }, wakeDisposition: "failed", wakeError: "Pi refused:\n boom" }];
	assert.match(core.formatTaskList([task], NOW, { includeHistory: true }), /wake=failed \(Pi refused: boom\)$/m);
});

test("the day that is scheduled is the one that was written, or the date is refused", () => {
	const now = new Date(2026, 11, 23, 12);
	const schedule = (text) => core.createScheduledTask({ action: "notify", message: "x", schedule: core.splitScheduleCommand(text, now).schedule, scope: "global", cwd: "/" }, now);
	for (const text of [
		"2027-02 30 10:00 :: pay rent", "2027-02 10:00 30 :: pay rent", "10:00 2027-02 30 :: pay rent", "2027-02, 30 :: pay rent",
		"2027-02 30 10:00Z :: pay rent", "2027-02 30 10:00 GMT+1 :: pay rent", "2027-04 31 :: pay rent", "2027-02 0 :: pay rent",
		"2027-02 30 pay rent", "2027-02 30 10:00 pay rent", "2027-02 28 5 :: pay rent",
		// Date.parse reads the number after the sign as a time zone, and the second year as February 30.
		"10:00 Sept.-5 2027 :: pay rent", "10:00 2027-Sept.-5 :: pay rent", "10:00 GMT Sept.-5 2027 :: pay rent", "Feb 2027 0030 :: pay rent", "10:00 2027 Sept.-0030 :: pay rent",
	]) assert.throws(() => schedule(text), /not a day that exists|Could not parse/, text);
	for (const [text, ...expected] of [
		["2027-02 28 10:00 :: pay rent", 2027, 1, 28, 10], ["2027-02 10:00 :: pay rent", 2027, 1, 1, 10], ["2027-02 28 :: pay rent", 2027, 1, 28],
		["2027-02 28 pay rent", 2027, 1, 28], ["2027-12-25T24:00 :: pay rent", 2027, 11, 26], ["10:00 2027-12-25 :: pay rent", 2027, 11, 25, 10],
		["10:00 Sept 5 2027 :: pay rent", 2027, 8, 5, 10], ["Sat Dec 25 2027 9:00 PM :: pay rent", 2027, 11, 25, 21],
		["10:00 12-25-2027 pm :: pay rent", 2027, 11, 25, 22], ["10:00 12-25-2027 pm pay rent", 2027, 11, 25, 22], ["10:00 Dec 25 2027 pm pay rent", 2027, 11, 25, 22],
	]) assert.equal(schedule(text).dueAt, new Date(...expected).toISOString(), text);
	for (const [text, expected] of [
		["2027-02 28 23:30Z :: pay rent", "2027-02-28T23:30:00.000Z"], ["2027-05-29 GMT :: pay rent", "2027-05-29T00:00:00.000Z"], ["2027-12-25T23:30:00-05:00 :: pay rent", "2027-12-26T04:30:00.000Z"],
		["Sat Dec 25 2027 00:30:00 GMT+0900 (Japan Standard Time) :: pay rent", "2027-12-24T15:30:00.000Z"], ["Dec 25 2027 11:00 pm EST :: pay rent", "2027-12-26T04:00:00.000Z"],
	]) assert.equal(schedule(text).dueAt, expected, text);
});

test("an hour after a month is not taken for its day", () => {
	for (const text of ["Dec 2027 5 PM pay rent", "2027-12 5 PM pay rent", "2027-12 05 am pay rent"]) {
		assert.throws(() => core.splitScheduleCommand(text, NOW), /is followed by the time \d+ [ap]m; put '::' before the payload/i, text);
	}
	for (const [text, schedule] of [["Dec 2027 25 PM review", "Dec 2027 25"], ["Dec 2027 5 PMs meet", "Dec 2027 5"], ["Feb 2027 PM review", "Feb 2027"], ["2027-12-05 PM review", "2027-12-05"]]) {
		assert.equal(core.splitScheduleCommand(text, NOW).schedule, schedule, text);
	}
	const when = (schedule) => core.createScheduledTask({ action: "notify", message: "x", schedule, scope: "global", cwd: "/" }, NOW).dueAt;
	assert.throws(() => when("10:00 GMT Sept.-5 2027"), /Could not parse/);
	assert.equal(core.splitScheduleCommand("2027/12/25 Z -0500 pay", NOW).schedule, "2027/12/25 Z -0500");
	assert.equal(when("2027/12/25 Z -0500"), "2027-12-25T05:00:00.000Z");
});

test("a date with a zone and no time is accepted wherever the computer is", (t) => {
	const zone = process.env.TZ;
	t.after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
	for (const TZ of ["America/New_York", "UTC", "Asia/Kolkata"]) {
		process.env.TZ = TZ;
		for (const schedule of ["2027-05-29 GMT", "May 29 2027 GMT", "2027-05-29T00:00Z"]) {
			assert.equal(core.createScheduledTask({ action: "notify", message: "x", schedule, scope: "global", cwd: "/" }, NOW).dueAt, "2027-05-29T00:00:00.000Z", `${schedule} ${TZ}`);
		}
	}
});

test("PM after the date belongs to the time in front of it", () => {
	for (const date of ["2027 Dec 25", "2027-Dec-25", "Dec 2027 25", "2027-12 25", "2027-12-25", "2027/12/25", "12/25/27", "Dec 25 27"]) {
		const { schedule, payload } = core.splitScheduleCommand(`10:00 ${date} PM sync`, NOW);
		assert.equal(payload, "sync", date);
		assert.equal(core.createScheduledTask({ action: "notify", message: "x", schedule, scope: "global", cwd: "/" }, NOW).dueAt, new Date(2027, 11, 25, 22).toISOString(), date);
	}
});

test("a date or tomorrow cannot silently drop a clock time into the payload", () => {
	const parsed = core.splitScheduleCommand("Dec 25 2027 8:3 call", NOW);
	assert.equal(parsed.payload, "call");
	assert.equal(core.parseWhen(parsed.schedule, NOW).dueAtMs, local(2027, 11, 25, 8, 3));
	for (const text of ["Dec 25 2027 25:3", "tomorrow 10:00Z", "tomorrow at 25:00", "tomorrow 9:3", "tomorrow 10:00+02:00", "tomorrow 13pm"]) {
		assert.throws(() => core.splitScheduleCommand(text + " call", NOW), /put '::' before the payload/, text);
	}
	assert.equal(core.splitScheduleCommand("tomorrow :: 10:00Z call", NOW).payload, "10:00Z call");
	assert.equal(core.splitScheduleCommand("tomorrow at work call", NOW).payload, "at work call");
	assert.equal(core.splitScheduleCommand("tomorrow 10:00 8:3 score", NOW).payload, "8:3 score");
});

test("a part of the time that cannot be read is an error, not the start of the payload", () => {
	for (const text of [
		"2027-12-25 5 p.m. call mom", "Dec 2027 5 p.m. sync", "Dec 2027 5 p. m. sync", "10:00 p.m., sync", "tomorrow 5 PM, sync", "2027-12-25T12:30 a.m. sync",
		"2027-12-25T10:00 PM pay rent", "2027-12-25T10:00 EST pay rent", "10:00 UTC standup", "tomorrow 10:00 CET call", "10:00 utc+2 call", "10:00 +02:00 call", "2027-12-25 10:00 CEST pay rent",
	]) assert.throws(() => core.splitScheduleCommand(text, NOW), /put '::' before the payload/, text);
	for (const [text, schedule] of [
		["17:00 PM review", "17:00"], ["Feb 2027 PM review", "Feb 2027"], ["5m PM review", "5m"], ["5m p.m. report", "5m"], ["5m UTC clock check", "5m"], ["tomorrow UTC rollout", "tomorrow"],
		["10:00 utc-offset check", "10:00"], ["10:00 est ce que ca marche", "10:00"], ["10:00 -v flag", "10:00"], ["10:00 a.md review", "10:00"], ["10:00 am, call", "10:00"], ["12:30 pm, call", "12:30"], ["9:30 pm PM review", "9:30 pm"], ["9:30 p.m. PM review", "9:30 p.m."], ["17:00 p.m. review", "17:00"], ["2027-12-25 10:00 GMT pay rent", "2027-12-25 10:00 GMT"],
	]) assert.equal(core.splitScheduleCommand(text, NOW).schedule, schedule, text);
	assert.equal(core.splitScheduleCommand("10:00 :: UTC standup", NOW).payload, "UTC standup");
});

test("an impossible date with spaces after a time is not a payload", () => {
	for (const date of ["2027 02 30", "2027 2 30", "2027 11 31", "02 30 2027", "2 30 2027"]) for (const time of ["10:00", "10am", "tomorrow 10:00"]) {
		assert.throws(() => core.splitScheduleCommand(`${time} ${date} pay rent`, NOW), /put '::' before the payload/, `${time} ${date}`);
	}
	assert.equal(core.splitScheduleCommand("10:00 2027 02 28 pay rent", NOW).schedule, "10:00 2027 02 28");
	for (const payload of ["2027 02 plan", "2027 budget 30", "2000 45 30 items", "2027 13 1 codes", "12 45 2027 codes", "3 5 people", "1234 5 678 parts"]) {
		assert.equal(core.splitScheduleCommand(`10:00 ${payload}`, NOW).payload, payload);
	}
});

test("a time zone by its city is an error, as it is not read", () => {
	for (const start of ["2027-12-25 10:00", "10:00", "tomorrow 5pm", "Dec 25 2027 10:00 AM"]) for (const zone of ["America/New_York", "Europe/Madrid", "europe/madrid,", "Etc/UTC", "America/Argentina/Salta"]) {
		assert.throws(() => core.splitScheduleCommand(`${start} ${zone} call`, NOW), /put '::' before the payload/, `${start} ${zone}`);
		assert.throws(() => core.parseWhen(`${start} ${zone}`, NOW), /Could not parse/, `${start} ${zone}`);
	}
	assert.equal(core.splitScheduleCommand("10:00 :: Europe/Madrid call", NOW).payload, "Europe/Madrid call");
	for (const payload of ["Asia/Pacific sync", "US/EU call", "and/or decide", "src/index.ts review", "/usr/bin/true", "http://example.com/"]) {
		assert.equal(core.splitScheduleCommand(`10:00 ${payload}`, NOW).payload, payload);
	}
	for (const start of ["5m", "tomorrow"]) assert.equal(core.splitScheduleCommand(`${start} Europe/Madrid office opens`, NOW).payload, "Europe/Madrid office opens");
});

test("a.m. and p.m. are read like AM and PM", () => {
	const day = (date, hour, minute = 0) => new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() + date, hour, minute).getTime();
	const next = (hour, minute = 0) => day(0, hour, minute) > NOW.getTime() ? day(0, hour, minute) : day(1, hour, minute);
	for (const [text, payload, due] of [
		["10:00 a.m. standup", "standup", next(10)], ["10:00 p.m. standup", "standup", next(22)], ["10:00p.m. standup", "standup", next(22)], ["12:30 A.M. backup", "backup", next(0, 30)],
		["tomorrow 5 p.m. sync", "sync", day(1, 17)], ["at 9 p.m call", "call", next(21)], ["5:00 p. m. llamada", "llamada", next(17)],
		["2027-12-25 5:00 p.m. call mom", "call mom", new Date(2027, 11, 25, 17).getTime()], ["10:00 2027-12-25 p.m. call mom", "call mom", new Date(2027, 11, 25, 22).getTime()], ["10:00 p.m. :: call", "call", next(22)],
	]) {
		const split = core.splitScheduleCommand(text, NOW);
		assert.equal(split.payload, payload, text);
		assert.equal(core.parseWhen(split.schedule, NOW).dueAtMs, due, text);
	}
});

test("an offset is read wherever Date.parse reads it", () => {
	const wrongDay = [["22:00 -0500, Dec 25 2027", "2027-12-26T03:00:00.000Z"], ["10:00 +0200, 2027-12-25", "2027-12-25T08:00:00.000Z"], ["22:00 -05:00; Dec 25 2027", "2027-12-26T03:00:00.000Z"],
		["22:00 2027-12-25 -05:00", "2027-12-26T03:00:00.000Z"], ["22:00 12/25/2027 -0500", "2027-12-26T03:00:00.000Z"], ["01:00 25 Dec 2027 +09:00", "2027-12-24T16:00:00.000Z"],
		["Sat Dec 25 22:00:00 2027 -0500", "2027-12-26T03:00:00.000Z"], ["22:00 Dec 25 2027 -0500", "2027-12-26T03:00:00.000Z"],
		["22:00 2027-12-25 -05", "2027-12-26T03:00:00.000Z"], ["22:00 Dec 25 2027 -5", "2027-12-26T03:00:00.000Z"], ["22:00 25 Dec 2027 -10", "2027-12-26T08:00:00.000Z"], ["05:00 2027-12-25 +13", "2027-12-24T16:00:00.000Z"]];
	for (const [schedule, expected] of wrongDay) {
		for (const text of [`${schedule} call mom`, `${schedule} :: call mom`]) {
			const split = core.splitScheduleCommand(text, NOW);
			assert.equal(split.payload, "call mom", text);
			assert.equal(new Date(core.parseWhen(split.schedule, NOW).dueAtMs).toISOString(), expected, text);
		}
	}
	for (const text of ["10:00 Dec 2027 -1000", "10:00 2027-12 -1000", "Dec 25 30 2027", "Dec 25 30 2027 10:00 -0500", "2027-10-05 Oct 22:00 -0500", "Dec 2027-12-25 22:00 -05:00", "22:00 2027-10-05 Oct -05:00"]) assert.throws(() => core.parseWhen(text, NOW), /Could not parse/, text);
	assert.equal(core.splitScheduleCommand("22:00 2027-12-25 +34 600 call", NOW).payload, "+34 600 call");
});

// Every spelling and position of an offset that Date.parse reads, at hours that
// move it to the day before, the same day and the day after.
test("an offset is read in every spelling and position, or the text is refused", () => {
	const hours = (sign, hour, minutes = 0) => (sign === "-" ? 1 : -1) * (hour * 60 + minutes) * 60_000;
	const offsets = [];
	for (const sign of ["+", "-"]) {
		for (const hour of [0, 3, 5, 9, 10, 12, 14]) {
			const long = String(hour).padStart(2, "0");
			for (const text of new Set([String(hour), long, `${hour}00`, `${hour}:00`, `${long}00`, `${long}:00`])) offsets.push([sign + text, hours(sign, hour)]);
			for (const text of new Set([`${hour}30`, `${hour}:30`, `${long}30`, `${long}:30`])) offsets.push([sign + text, hours(sign, hour, 30)]);
		}
	}
	const dates = ["2027-12-25", "2027/12/25", "12/25/2027", "Dec 25 2027", "December 25, 2027", "25 Dec 2027", "Sat, 25 Dec 2027"];
	const orders = {
		"time offset date": (time, offset, date) => `${time} ${offset} ${date}`,
		"time offset, date": (time, offset, date) => `${time} ${offset}, ${date}`,
		"time date offset": (time, offset, date) => `${time} ${date} ${offset}`,
		"date time offset": (time, offset, date) => `${date} ${time} ${offset}`,
		"date timeoffset": (time, offset, date) => `${date} ${time}${offset}`,
	};
	const refused = {};
	let read = 0;
	for (const [order, join] of Object.entries(orders)) {
		for (const date of dates) for (const hour of [0, 5, 10, 22]) for (const [offset, ms] of offsets) {
			const schedule = join(`${String(hour).padStart(2, "0")}:00`, offset, date);
			const expected = Date.UTC(2027, 11, 25, hour) + ms;
			// 0.11.1 and Date.parse agree on what the text means.
			if (Date.parse(schedule) !== expected) continue;
			for (const text of [`${schedule} call mom`, `${schedule} :: call mom`]) {
				let split;
				try {
					split = core.splitScheduleCommand(text, NOW);
				} catch {
					refused[order] = [...(refused[order] ?? []), text];
					continue;
				}
				assert.equal(new Date(core.parseWhen(split.schedule, NOW).dueAtMs).toISOString(), new Date(expected).toISOString(), text);
				assert.equal(split.payload, "call mom", text);
				read++;
			}
		}
	}
	assert.deepEqual(refused, {});
	assert.ok(read > 10_000, String(read));
});

const readAt = (text) => {
	const split = core.splitScheduleCommand(text, NOW);
	return [new Date(core.parseWhen(split.schedule, NOW).dueAtMs).toISOString(), split.payload];
};
const localIso = (...args) => new Date(...args).toISOString();

test("a payload that starts with AM or PM does not change the hour of a date", () => {
	for (const date of ["2027-12-25", "Dec 25 2027", "25 Dec 2027", "12/25/2027"]) for (const [half, hour] of [["a.m.", 8], ["p.m.", 20], ["AM", 8], ["pm", 20]]) {
		for (const payload of ["PM review", "AM shift notes", "p.m. handover"]) for (const separator of [" ", " :: "]) {
			assert.deepEqual(readAt(`${date} 8:00 ${half}${separator}${payload}`), [localIso(2027, 11, 25, hour), payload]);
			assert.deepEqual(readAt(`8:00 ${half} ${date}${separator}${payload}`), [localIso(2027, 11, 25, hour), payload]);
		}
	}
});

test("a zone before a date is read like one after its time", () => {
	const dates = [["2027-12-25 10:00", "10:00"], ["2027-12-25 9:00 a.m.", "09:00"], ["Dec 25 2027 10:00 PM", "22:00"], ["2027-Dec-25 12:15:00", "12:15"], ["Sat, 25 Dec 2027 10:00", "10:00"], ["10:00 2027-12-25", "10:00"]];
	const zones = { UTC: "Z", GMT: "Z", utc: "Z", EST: "-05:00", PDT: "-07:00", "GMT-05": "-05:00", "UTC-10": "-10:00", "UTC+5:30": "+05:30", "UTC +5:30": "+05:30", "UTC,": "Z", "+5:30": "+05:30", "-05:00": "-05:00", "-0500": "-05:00", "+3": "+03:00" };
	for (const [zone, offset] of Object.entries(zones)) for (const [date, time] of dates) for (const before of ["", "on "]) for (const separator of [" ", " :: "]) {
		const text = `${before}${zone} ${date}${separator}call mom`;
		assert.deepEqual(readAt(text), [new Date(`2027-12-25T${time}:00${offset}`).toISOString(), "call mom"], text);
	}
	assert.deepEqual(readAt("Sat UTC 2027-12-25 10:00 :: call mom"), ["2027-12-25T10:00:00.000Z", "call mom"]);
	assert.deepEqual(readAt("2027-12-25 UTC 10:00 :: call mom"), ["2027-12-25T10:00:00.000Z", "call mom"]);
	for (const text of ["EST 2027-12-25 10:00 UTC", "UTC 2027-12-25 10:00 -0500", "+5:30 2027-12-25 10:00 -05:00"]) assert.throws(() => core.parseWhen(text, NOW), /Could not parse/, text);
	for (const [zone, offset] of [["UTC-3:15", "-03:15"], ["+01:00", "+01:00"], ["-0615", "-06:15"], ["UTC", "Z"], ["GMT -3:45", "-03:45"]]) for (const [hour, time] of [["4am", "04:00"], ["4 pm", "16:00"], ["12 a.m.", "00:00"]]) for (const date of ["Jun 25 2042", "2042-06-25", "25 Jun 2042"]) {
		assert.deepEqual(readAt(`${zone} ${date} ${hour} call mom`), [new Date(`2042-06-25T${time}:00${offset}`).toISOString(), "call mom"], `${zone} ${date} ${hour}`);
	}
	for (const [time, iso] of [["9:30:15 PM", "21:30:15.000"], ["9:30:15.5 pm", "21:30:15.500"], ["11:05 am", "11:05:00.000"]]) assert.deepEqual(readAt(`UTC 2027-12-25 ${time} call mom`), [`2027-12-25T${iso}Z`, "call mom"]);
	assert.throws(() => core.parseWhen("UTC 2027-12-25", NOW), /Could not parse/, "midnight there or here");
});

test("an offset between a clock time and a date does not hide the date", () => {
	for (const time of ["5 p.m.", "5pm", "17:00", "5:00 p.m."]) for (const offset of ["-5", "-05", "-5:00", "-0500", "-05:00", "+530"]) for (const date of ["2027-12-25", "Dec 25 2027", "25 Dec 2027"]) {
		for (const comma of ["", ","]) for (const separator of [" ", " :: "]) {
			const text = `${time} ${offset}${comma} ${date}${separator}call mom`;
			let read;
			try { read = readAt(text); } catch { continue; }
			assert.deepEqual(read, [new Date(`Dec 25 2027 17:00 ${offset}`).toISOString(), "call mom"], text);
		}
	}
	assert.equal(core.splitScheduleCommand("5 p.m. -5 degrees check", NOW).payload, "-5 degrees check");
});

test("a number that cannot be an offset stays in the payload", () => {
	for (const payload of ["-375 calories", "+999 votes", "+1530 points", "-9900 balance", "+15:00 left"]) for (const start of ["10:00 Dec 25 2027", "Dec 25 2027 10:00", "2027-12-25 10:00", "10:00 2027-12-25"]) {
		assert.deepEqual(readAt(`${start} ${payload}`), [localIso(2027, 11, 25, 10), payload]);
	}
	for (const zone of ["-0:30", "+05:30", "GMT-3"]) for (const payload of ["-330 calories", "+5 votes"]) {
		const read = readAt(`2027-12-25 10:00 ${zone} ${payload}`);
		assert.deepEqual(read, [new Date(`Dec 25 2027 10:00 ${zone}`).toISOString(), payload]);
	}
});

test("a zone is noticed before a punctuation mark too", () => {
	for (const start of ["10:00", "2027-12-25 10:00", "tomorrow 10:00"]) for (const zone of ["CET", "CEST", "JST", "+02:00", "-0500", "-5:00", "+5:30"]) for (const mark of ["", ",", ":", ";"]) {
		const text = `${start} ${zone}${mark} call mom`;
		let read;
		try { read = readAt(text); } catch (error) { assert.match(error.message, /put '::' before the payload/, text); continue; }
		assert.match(zone, /\d/, text);
		assert.deepEqual(read, [new Date(`Dec 25 2027 10:00 ${zone}`).toISOString(), "call mom"], text);
	}
});

test("an offset or a comma between a date and its time does not hide the time", () => {
	for (const text of ["Dec 25 2027 -9 3 p.m. call mom", "2027-12-25 -05:00 8:30 call mom", "12/25/2027 +0530 4pm call mom", "25 Dec 2027, -5 10:00 call mom"]) {
		let read;
		try { read = readAt(text); } catch (error) { assert.match(error.message, /put '::' before the payload/, text); continue; }
		assert.equal(read[1], "call mom", text);
		assert.equal(read[0], new Date(Date.parse(text.replace(" call mom", "").replace("p.m.", "pm"))).toISOString(), text);
	}
	assert.throws(() => core.splitScheduleCommand("12pm , 2027/12/25 call mom", NOW), /is followed by the date/);
	assert.equal(core.splitScheduleCommand("Dec 25 2027 -9 degrees", NOW).payload, "-9 degrees");
});

test("a second zone is never read or dropped without an error", () => {
	for (const start of ["2027-12-25 10:00 -05:00", "Dec 25 2027 10:00 +5:30", "10:00 2027-12-25 -9", "2027-12-25 10:00 GMT-3", "12/25/2027 10:00-12:00", "10:00-11:00 2027-12-25"]) {
		for (const zone of ["EST", "UTC", "GMT+2", "-0415"]) {
			assert.throws(() => core.parseWhen(`${start} ${zone}`, NOW), /Could not parse/, `${start} ${zone}`);
			assert.throws(() => core.splitScheduleCommand(`${start} ${zone} call`, NOW), /put '::' before the payload/, `${start} ${zone}`);
			assert.equal(core.splitScheduleCommand(`${start} :: ${zone} call`, NOW).payload, `${zone} call`);
		}
	}
	assert.throws(() => core.parseWhen("+01:00 2027-12-25 9:00 PM UTC", NOW), /Could not parse/);
	assert.equal(core.splitScheduleCommand("2027-12-25 10:00 -9 Z index fix", NOW).payload, "Z index fix");
	// Date.prototype.toString names the zone twice, and so does Go for UTC.
	for (const [text, hour] of [["Sat Dec 25 2027 10:00:00 GMT-0800 (PST)", 18], ["2027-12-25 10:00:00 +0000 UTC", 10], ["Sat Dec 25 10:00 +0000 UTC 2027", 10], ["10:00 PM +00:00 GMT 25 Dec 2027", 22]]) {
		assert.equal(core.parseWhen(text, NOW).dueAtMs, Date.UTC(2027, 11, 25, hour), text);
	}
});

test("a time that a clock change moves to the next day is still a time of the day that was written", (t) => {
	const zone = process.env.TZ;
	t.after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
	process.env.TZ = "America/Nuuk"; // From 22:00 to 23:00 on that day
	for (const [text, iso] of [["2027-03-27T23:30:00Z", "2027-03-27T23:30:00.000Z"], ["2027-03-27 23:30 UTC", "2027-03-27T23:30:00.000Z"], ["2027-03-27T22:30:00-05:00", "2027-03-28T03:30:00.000Z"], ["Mar 27 2027 23:30 +5:30", "2027-03-27T18:00:00.000Z"]]) {
		assert.equal(new Date(core.parseWhen(text, NOW).dueAtMs).toISOString(), iso, text);
	}
	assert.throws(() => core.parseWhen("Feb 30 2027 23:30 UTC", NOW), /Could not parse/);
});
