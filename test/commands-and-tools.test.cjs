"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { harness } = require("./helpers/runtime-harness.cjs");

const ROOT = path.resolve(__dirname, "..");
const noRun = async () => assert.fail("no task should run");
const theme = { fg: (_c, s) => s, bold: (s) => s };
const TextStub = class { constructor(text) { this.text = text; } };

async function setup(overrides = { Text: TextStub }) {
	const runtime = await harness(ROOT, noRun, overrides);
	await runtime.start();
	const notes = [], widgets = [], statuses = [];
	const ctx = {
		...runtime.context,
		hasUI: true,
		ui: {
			notify: (message, level) => notes.push({ message, level }),
			setWidget: (...args) => widgets.push(args),
			setStatus: (...args) => statuses.push(args),
		},
	};
	const run = (name, args = "") => runtime.commands[name].handler(args, ctx);
	return { runtime, notes, widgets, statuses, ctx, run };
}

const plain = (v) => JSON.parse(JSON.stringify(v));
const lastNote = (notes) => notes.at(-1);
const mk = (runtime, extra = {}) => runtime.call("schedule_task", { action: "notify", type: "once", schedule: "1h", message: "m", ...extra });

test("/schedule warns with usage when no arguments are given and creates nothing", async () => {
	const { runtime, notes, run } = await setup();
	try {
		await run("schedule", "   ");
		assert.equal(lastNote(notes).level, "warning");
		assert.match(lastNote(notes).message, /^Usage: \/schedule/);
		assert.deepEqual(await runtime.tasks().catch(() => []), []);
	} finally { await runtime.close(); }
});

test("/schedule persists notify, prompt, shell and message payloads in the matching task field", async () => {
	const { runtime, notes, run } = await setup();
	try {
		await run("schedule", "notify in 1h :: hello");
		await run("schedule", "prompt in 1h :: wake up");
		await run("schedule", "shell in 1h :: echo hi");
		await run("schedule", "message in 1h :: custom");
		assert.deepEqual(notes.map((n) => n.level), ["info", "info", "info", "info"]);
		const tasks = await runtime.tasks();
		const by = (action) => tasks.find((t) => t.action === action);
		assert.equal(by("notify").message, "hello");
		assert.equal(by("prompt").prompt, "wake up");
		assert.equal(by("shell").command, "echo hi");
		assert.equal(by("message").message, "custom");
		assert.ok(tasks.every((t) => t.cwd === ROOT && t.scope === "session"));
		assert.ok(runtime.messages.some((m) => m.message.details?.task?.action === "shell"));
	} finally { await runtime.close(); }
});

test("/schedule reports parse errors at error level instead of throwing", async () => {
	const { runtime, notes, run } = await setup();
	try {
		await run("schedule", "notify in 1h ::");
		assert.equal(lastNote(notes).level, "error");
		assert.match(lastNote(notes).message, /Usage with separator/);
	} finally { await runtime.close(); }
});

test("/schedule reports the persisted-session requirement for session scope without a session file", async () => {
	const { runtime, notes, ctx } = await setup();
	try {
		const noSession = { ...ctx, sessionManager: { getSessionFile: () => undefined } };
		await runtime.commands.schedule.handler("notify in 1h :: hi", noSession);
		assert.equal(lastNote(notes).level, "error");
		assert.match(lastNote(notes).message, /Session-scoped tasks require a persisted Pi session/);
		await assert.rejects(
			runtime.tools.schedule_task.execute("t", { action: "notify", schedule: "1h", message: "x" }, undefined, undefined, noSession),
			/Session-scoped tasks require a persisted Pi session/,
		);
		const created = await runtime.tools.schedule_task.execute("t", { action: "notify", schedule: "1h", message: "x", scope: "global" }, undefined, undefined, noSession);
		assert.equal(created.details.task.scope, "global");
		assert.equal(created.details.task.sessionFile, undefined);
	} finally { await runtime.close(); }
});

test("/remind warns on empty args, creates a notify task, and reports invalid schedules", async () => {
	const { runtime, notes, run } = await setup();
	try {
		await run("remind", "");
		assert.equal(lastNote(notes).level, "warning");
		assert.match(lastNote(notes).message, /^Usage: \/remind/);
		await run("remind", "in 1h drink water");
		assert.equal(lastNote(notes).level, "info");
		const [task] = await runtime.tasks();
		assert.equal(task.action, "notify");
		assert.equal(task.message, "drink water");
		await run("remind", "in 1h ::");
		assert.equal(lastNote(notes).level, "error");
	} finally { await runtime.close(); }
});

test("/schedules lists visible tasks and honors all/history views", async () => {
	const { runtime, run } = await setup();
	try {
		const a = await mk(runtime, { message: "pending-one" });
		const b = await mk(runtime, { message: "to-cancel" });
		await runtime.call("cancel_scheduled_task", { id: b.details.task.id });
		await run("schedules", "");
		let last = runtime.messages.at(-1);
		assert.equal(last.message.details.includeAll, false);
		assert.match(last.message.content, new RegExp(a.details.task.id.slice(0, 6)));
		assert.doesNotMatch(last.message.content, new RegExp(b.details.task.id));
		await run("schedules", " ALL ");
		last = runtime.messages.at(-1);
		assert.deepEqual([last.message.details.includeAll, last.message.details.includeHistory], [true, false]);
		await run("schedules", "history");
		last = runtime.messages.at(-1);
		assert.deepEqual([last.message.details.includeAll, last.message.details.includeHistory], [true, true]);
		assert.equal(last.message.details.tasks.length, 2);
	} finally { await runtime.close(); }
});

test("/schedule-cancel warns without an id, cancels by prefix, and errors on unknown ids", async () => {
	const { runtime, notes, run } = await setup();
	try {
		await run("schedule-cancel", " ");
		assert.equal(lastNote(notes).level, "warning");
		assert.match(lastNote(notes).message, /^Usage: \/schedule-cancel/);
		const { task } = (await mk(runtime)).details;
		await run("schedule-cancel", task.id.slice(0, 8));
		assert.equal(lastNote(notes).level, "info");
		assert.equal((await runtime.tasks())[0].status, "cancelled");
		await run("schedule-cancel", "nope-nope");
		assert.equal(lastNote(notes).level, "error");
		assert.match(lastNote(notes).message, /not found/i);
	} finally { await runtime.close(); }
});

test("/schedule-disable and /schedule-enable toggle the persisted task and report errors", async () => {
	const { runtime, notes, run } = await setup();
	try {
		const { task } = (await mk(runtime)).details;
		await run("schedule-disable", task.id);
		assert.equal(lastNote(notes).message, `Disabled scheduled task ${task.id}`);
		assert.equal((await runtime.tasks())[0].enabled, false);
		await run("schedule-enable", task.id);
		assert.equal(lastNote(notes).message, `Enabled scheduled task ${task.id}`);
		assert.equal((await runtime.tasks())[0].enabled, true);
		await run("schedule-disable", "missing");
		assert.equal(lastNote(notes).level, "error");
		await run("schedule-enable", "missing");
		assert.equal(lastNote(notes).level, "error");
	} finally { await runtime.close(); }
});

test("/schedule-remove deletes only tasks visible to the session and reports errors", async () => {
	const { runtime, notes, run, ctx } = await setup();
	try {
		const mine = (await mk(runtime)).details.task;
		const other = { ...ctx, sessionManager: { getSessionFile: () => ctx.sessionManager.getSessionFile() + ".other" } };
		const foreign = (await runtime.tools.schedule_task.execute("t", { action: "notify", schedule: "1h", message: "f" }, undefined, undefined, other)).details.task;
		await run("schedule-remove", foreign.id);
		assert.equal(lastNote(notes).level, "error");
		await run("schedule-remove", mine.id);
		assert.equal(lastNote(notes).message, `Removed scheduled task ${mine.id}`);
		assert.deepEqual((await runtime.tasks()).map((t) => t.id), [foreign.id]);
		await run("schedule-remove", "");
		assert.equal(lastNote(notes).level, "error");
	} finally { await runtime.close(); }
});

test("/schedule-cleanup removes only finished or disabled visible tasks", async () => {
	const { runtime, notes, run } = await setup();
	try {
		const keep = (await mk(runtime, { message: "keep" })).details.task;
		const cancelled = (await mk(runtime)).details.task;
		const disabled = (await mk(runtime, { enabled: false })).details.task;
		await runtime.call("cancel_scheduled_task", { id: cancelled.id });
		await run("schedule-cleanup", "");
		assert.equal(lastNote(notes).message, "Cleaned up 2 scheduled task(s)");
		assert.deepEqual((await runtime.tasks()).map((t) => t.id), [keep.id]);
		assert.ok(disabled.id);
	} finally { await runtime.close(); }
});

test("/schedule-widget accepts off/false/0 and on/true/1/empty, and rejects other values", async () => {
	const { runtime, notes, run } = await setup();
	try {
		for (const v of ["off", "FALSE", "0"]) {
			await run("schedule-widget", v);
			assert.equal(lastNote(notes).message, "Schedule widget disabled");
			assert.equal(lastNote(notes).level, "info");
		}
		for (const v of ["on", "true", "1", ""]) {
			await run("schedule-widget", v);
			assert.equal(lastNote(notes).message, "Schedule widget enabled");
		}
		const count = notes.length;
		await run("schedule-widget", "maybe");
		assert.equal(notes.length, count + 1);
		assert.equal(lastNote(notes).level, "warning");
		assert.match(lastNote(notes).message, /^Usage: \/schedule-widget/);
	} finally { await runtime.close(); }
});

test("schedule_task prepareArguments aliases whenText to when and leaves other input untouched", async () => {
	const runtime = await harness(ROOT, noRun);
	try {
		const prep = runtime.tools.schedule_task.prepareArguments;
		assert.equal(prep(null), null);
		assert.equal(prep("str"), "str");
		assert.deepEqual(JSON.parse(JSON.stringify(prep({ whenText: "5m", action: "notify" }))), { whenText: "5m", action: "notify", when: "5m" });
		const withSchedule = { whenText: "5m", schedule: "1h" };
		assert.equal(prep(withSchedule), withSchedule);
		const withWhen = { whenText: "5m", when: "2h" };
		assert.equal(prep(withWhen), withWhen);
		const nonString = { whenText: 5 };
		assert.equal(prep(nonString), nonString);
	} finally { await runtime.close(); }
});

test("schedule_task accepts the when alias and returns pending tasks", async () => {
	const { runtime } = await setup();
	try {
		const viaWhen = await runtime.call("schedule_task", { action: "notify", when: "1h", message: "w" });
		assert.equal(viaWhen.details.task.schedule, "1h");
		const viaText = await runtime.call("schedule_task", runtime.tools.schedule_task.prepareArguments({ action: "notify", whenText: "2h", message: "t" }));
		assert.equal(viaText.details.task.schedule, "2h");
		assert.equal(viaText.details.pending.length, 2);
		assert.match(viaText.content[0].text, /\S/);
		const cwdTask = await runtime.call("schedule_task", { action: "notify", schedule: "1h", message: "c", cwd: "/custom/dir" });
		assert.equal(cwdTask.details.task.cwd, "/custom/dir");
	} finally { await runtime.close(); }
});

test("schedule_task renderCall shows action, type and schedule with defaults", async () => {
	const runtime = await harness(ROOT, noRun, { Text: TextStub });
	try {
		const { renderCall } = runtime.tools.schedule_task;
		assert.equal(renderCall({ action: "shell", type: "interval", schedule: "5m" }, theme).text, "schedule_task shell/interval 5m");
		assert.equal(renderCall({ when: "1h" }, theme).text, "schedule_task prompt/once 1h");
		assert.equal(renderCall({}, theme).text, "schedule_task prompt/once ");
	} finally { await runtime.close(); }
});

test("schedule_task renderResult shows the result text or a default when none", async () => {
	const runtime = await harness(ROOT, noRun, { Text: TextStub });
	try {
		const { renderResult } = runtime.tools.schedule_task;
		assert.equal(renderResult({ content: [{ type: "text", text: "done" }] }, {}, theme).text, "✓ done");
		assert.equal(renderResult({ content: [{ type: "image" }] }, {}, theme).text, "✓ Scheduled");
		assert.equal(renderResult({}, {}, theme).text, "✓ Scheduled");
	} finally { await runtime.close(); }
});

test("list_scheduled_tasks filters by status, id prefix and history options", async () => {
	const { runtime } = await setup();
	try {
		const a = (await mk(runtime, { message: "alpha" })).details.task;
		const b = (await mk(runtime, { message: "beta" })).details.task;
		await runtime.call("cancel_scheduled_task", { id: b.id });
		const pending = await runtime.call("list_scheduled_tasks", {});
		assert.deepEqual(plain(pending.details.tasks.map((t) => t.id)).sort(), [a.id, b.id].sort());
		assert.doesNotMatch(pending.content[0].text, new RegExp(b.id));
		const all = await runtime.call("list_scheduled_tasks", { includeAll: true });
		assert.match(all.content[0].text, new RegExp(b.id));
		const one = await runtime.call("list_scheduled_tasks", { id: b.id.slice(0, -1) });
		assert.deepEqual(plain(one.details.tasks.map((t) => t.id)), [b.id]);
		assert.match(one.content[0].text, new RegExp(b.id));
		const hist = await runtime.call("list_scheduled_tasks", { includeHistory: true });
		assert.equal(hist.details.tasks.length, 2);
		await assert.rejects(runtime.call("list_scheduled_tasks", { id: "zzzz-missing" }), /Scheduled task not found: zzzz-missing/);
	} finally { await runtime.close(); }
});

test("cancel_scheduled_task cancels by id and rejects unknown ids", async () => {
	const { runtime } = await setup();
	try {
		const { task } = (await mk(runtime)).details;
		const res = await runtime.call("cancel_scheduled_task", { id: task.id });
		assert.equal(res.details.task.status, "cancelled");
		assert.deepEqual(plain(res.details.pending), []);
		await assert.rejects(runtime.call("cancel_scheduled_task", { id: "nope" }), /not found/i);
	} finally { await runtime.close(); }
});

test("manage_scheduled_task cleanup removes finished tasks and reports the count", async () => {
	const { runtime } = await setup();
	try {
		const a = (await mk(runtime)).details.task;
		const b = (await mk(runtime)).details.task;
		await runtime.call("cancel_scheduled_task", { id: a.id });
		const res = await runtime.call("manage_scheduled_task", { action: "cleanup" });
		assert.equal(res.content[0].text, "Cleaned up 1 scheduled task(s).");
		assert.deepEqual(plain(res.details.removed.map((t) => t.id)), [a.id]);
		assert.deepEqual((await runtime.tasks()).map((t) => t.id), [b.id]);
	} finally { await runtime.close(); }
});

test("manage_scheduled_task requires an id for non-cleanup actions", async () => {
	const { runtime } = await setup();
	try {
		await assert.rejects(runtime.call("manage_scheduled_task", { action: "enable" }), /id is required for this management action/);
	} finally { await runtime.close(); }
});

test("manage_scheduled_task disables, enables and removes tasks", async () => {
	const { runtime } = await setup();
	try {
		const { task } = (await mk(runtime)).details;
		const off = await runtime.call("manage_scheduled_task", { action: "disable", id: task.id });
		assert.equal(off.content[0].text, `disable scheduled task ${task.id}`);
		assert.equal((await runtime.tasks())[0].enabled, false);
		await runtime.call("manage_scheduled_task", { action: "enable", id: task.id });
		assert.equal((await runtime.tasks())[0].enabled, true);
		const removed = await runtime.call("manage_scheduled_task", { action: "remove", id: task.id });
		assert.equal(removed.details.task.id, task.id);
		assert.deepEqual(await runtime.tasks(), []);
		await assert.rejects(runtime.call("manage_scheduled_task", { action: "remove", id: task.id }), /not found/i);
	} finally { await runtime.close(); }
});

test("manage_scheduled_task update changes scope, clearing or setting the session file accordingly", async () => {
	const { runtime, ctx } = await setup();
	try {
		const { task } = (await mk(runtime)).details;
		assert.equal(task.sessionFile, runtime.context.sessionManager.getSessionFile());
		await runtime.call("manage_scheduled_task", { action: "update", id: task.id, scope: "global", name: "renamed" });
		let stored = (await runtime.tasks())[0];
		assert.equal(stored.scope, "global");
		assert.equal(stored.name, "renamed");
		assert.ok(!stored.sessionFile);
		await runtime.call("manage_scheduled_task", { action: "update", id: task.id, scope: "session" });
		stored = (await runtime.tasks())[0];
		assert.equal(stored.scope, "session");
		assert.equal(stored.sessionFile, runtime.context.sessionManager.getSessionFile());
		await runtime.call("manage_scheduled_task", { action: "update", id: task.id, message: "no scope change" });
		assert.equal((await runtime.tasks())[0].scope, "session");
		const noSession = { ...ctx, sessionManager: { getSessionFile: () => undefined } };
		await runtime.call("manage_scheduled_task", { action: "update", id: task.id, scope: "cwd" });
		await assert.rejects(
			runtime.tools.manage_scheduled_task.execute("t", { action: "update", id: task.id, scope: "session" }, undefined, undefined, noSession),
			/Session-scoped tasks require a persisted Pi session/,
		);
	} finally { await runtime.close(); }
});

test("schedule_task falls back to whenText when schedule and when are absent", async () => {
	const { runtime } = await setup();
	try {
		const created = await runtime.call("schedule_task", { action: "notify", whenText: "3h", message: "legacy" });
		assert.equal(created.details.task.schedule, "3h");
	} finally { await runtime.close(); }
});

test("commands report non-Error failures by stringifying the thrown value at error level", async () => {
	const { runtime, notes, ctx } = await setup();
	try {
		await mk(runtime);
		const throwing = (value) => ({ ...ctx, sessionManager: { getSessionFile: () => { throw value; } } });
		const bad = throwing("string failure");
		for (const [name, args] of [
			["schedule", "notify in 1h :: hi"],
			["remind", "in 1h hi"],
			["schedule-cancel", "x"],
			["schedule-enable", "x"],
			["schedule-disable", "x"],
			["schedule-remove", "x"],
			["schedules", ""],
			["schedule-cleanup", ""],
		]) {
			notes.length = 0;
			await runtime.commands[name].handler(args, bad);
			assert.deepEqual(notes, [{ message: "string failure", level: "error" }], name);
		}
		assert.equal((await runtime.tasks()).length, 1);
	} finally { await runtime.close(); }
});

test("adding a prompt to a task that never wakes says so in the reply", async () => {
	const runtime = await harness(ROOT, async () => assert.fail("must not run"));
	try {
		await runtime.start();
		const { details } = await runtime.call("schedule_task", { action: "shell", schedule: "1h", command: "check" });
		const update = async (updates) => (await runtime.call("manage_scheduled_task", { action: "update", id: details.task.id, ...updates })).content[0].text;
		for (const field of ["followUpPrompt", "successPrompt", "failurePrompt"]) {
			assert.match(await update({ [field]: "Look at it" }), /wakeOn is never, so this prompt will not wake the agent; set wakeOn too\.$/);
		}
		assert.equal((await runtime.tasks())[0].wakeOn, "never", "the policy is not changed for the user");
		assert.doesNotMatch(await update({ schedule: "2h" }), /wakeOn/);
		assert.doesNotMatch(await update({ failurePrompt: "" }), /wakeOn/);
		assert.doesNotMatch(await update({ failurePrompt: "Look at it", wakeOn: "failure" }), /wakeOn/);
	} finally {
		await runtime.close();
	}
});

test("commands and tools agree on visible history and cancellation by prefix", async () => {
	const { runtime, notes, run } = await setup();
	try {
		const first = (await mk(runtime)).details.task;
		const second = (await mk(runtime)).details.task;
		await run("schedule-cancel", first.id.slice(0, -1));
		const result = await runtime.call("cancel_scheduled_task", { id: second.id.slice(0, -1) });
		assert.equal(lastNote(notes).message, result.content[0].text.replace(second.id, first.id));
		await run("schedules", "history");
		const listed = await runtime.call("list_scheduled_tasks", { includeHistory: true });
		const message = runtime.messages.at(-1).message;
		assert.deepEqual(plain(message.details.tasks), plain(listed.details.tasks));
		assert.equal(message.content, listed.content[0].text);
	} finally { await runtime.close(); }
});

test("the Pi task schema accepts the same choices as the scheduler", async () => {
	const core = require("../extensions/scheduler/scheduler-core.cjs");
	const { runtime } = await setup();
	try {
		const fields = runtime.tools.schedule_task.parameters.properties;
		for (const [field, values] of Object.entries({
			action: core.VALID_ACTIONS, type: core.VALID_TYPES, scope: core.VALID_SCOPES,
			wakeOn: core.VALID_WAKE_ON, stopOn: core.VALID_STOP_ON,
		})) assert.deepEqual(plain(fields[field].enum), [...values]);
	} finally { await runtime.close(); }
});
