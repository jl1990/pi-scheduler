"use strict";

// What the scheduler shows, tells the agent, and passes on to the core.

const test = require("node:test");
const assert = require("node:assert/strict");
const { until } = require("./helpers/runtime-harness.cjs");
const { DEAD_PID, ROOT, SESSION, makeTask, sharedState } = require("./helpers/shared-state.cjs");

const theme = { fg: (color, text) => `<${color}>${text}`, bold: (text) => text };
// Anything a terminal could act on, other than newline and tab.
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;

const NOISY = [
	"\x1b[?25l\x1b[2J\x1b[1;31mred\x1b[0m text",
	"\x1b]0;window title\x07titled",
	"\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\",
	"\x1bP1;2|device string\x1b\\dcs \x1b(Bcharset \x9b31mC1",
	"windows line\r",
	"10%\r20%\tdone\x07\x00",
	"\x1b]0;never ended",
	"kept",
].join("\n");
const PLAIN = "red text\ntitled\nlink\ndcs charset C1\nwindows line\n10%\n20%\tdone\n0;never ended\nkept";

async function runShell(t, result, task = {}) {
	const shared = await sharedState(t, {
		tasks: [makeTask({ action: "shell", command: "check", wakeOn: "always", followUpPrompt: "Look.", due: -1000, ...task })],
	});
	const h = await shared.open({ exec: async () => ({ code: 1, killed: false, stdout: "", stderr: "", ...result }) });
	const notes = [];
	h.context.hasUI = true;
	h.context.ui = { notify: (message) => notes.push(message), setWidget() {} };
	await h.start();
	await until(async () => (await shared.read()).tasks[0].history?.length === 1, "command finished");
	await h.settle();
	return { h, notes, task: (await shared.read()).tasks[0] };
}

test("terminal control codes in command output reach neither the agent nor the terminal", async (t) => {
	const { h } = await runShell(t, { stdout: NOISY, stderr: NOISY });
	const [{ message }] = h.messages.filter(({ options }) => options?.triggerTurn);
	assert.doesNotMatch(message.content, CONTROL);
	assert.ok(message.content.includes(`STDOUT:\n\`\`\`\n${PLAIN}\n\`\`\``));
	assert.ok(message.content.includes(`STDERR:\n\`\`\`\n${PLAIN}\n\`\`\``));
	assert.doesNotMatch(message.details.stderrPreview, CONTROL);
	assert.match(message.details.stderrPreview, /^red text\ntitled\nlink\n/);
});

test("messages saved with control codes by an earlier version are cleaned when shown", async (t) => {
	const h = await (await sharedState(t)).open();
	const render = (message, expanded) => h.messageRenderers["scheduled-task"](message, { expanded }, theme).text;
	const details = { kind: "shell-wake", label: "a\x1b[2Jb", code: 1, stderrPreview: "\x1b[31mbad", instruction: "\x1b]0;t\x07look" };
	for (const text of [
		render({ content: NOISY, details }, true), render({ content: NOISY, details }, false),
		render({ content: NOISY, details: { task: { command: "\x1b[2J" } } }, true),
	]) assert.doesNotMatch(text, CONTROL);
	assert.match(render({ content: NOISY, details }, false), /ab[\s\S]*bad[\s\S]*look/);
});

test("a change that is only in the control codes still counts as a change", async (t) => {
	const colors = ["\x1b[31mstate", "\x1b[32mstate"];
	const shared = await sharedState(t);
	const h = await shared.open({ exec: async () => ({ code: 0, killed: false, stdout: colors.shift(), stderr: "" }) });
	await h.start();
	await h.call("schedule_task", { action: "shell", type: "interval", schedule: "0.02s", command: "check", wakeOn: "change", maxRuns: 2 });
	await until(() => h.turns().length === 1, "woken by the second run");
	assert.match(h.turns()[0], /\nstate\n/);
});

test("the start and finish notices show the command as its one-line summary", async (t) => {
	const command = `echo ${"x".repeat(200)}`;
	const { h, notes } = await runShell(t, { code: 0 }, { command, wakeOn: "never", followUpPrompt: undefined });
	const summary = `${command.slice(0, 97)}...`;
	assert.deepEqual(notes, [`Running scheduled command: ${summary}`]);
	assert.ok(h.shown()[0].endsWith(`finished with exit code 0: ${summary}`));
});

test("a failed schedule_task is not shown as a success", async (t) => {
	const { tools } = await (await sharedState(t)).open();
	const result = { content: [{ type: "text", text: "Could not parse scheduled time" }] };
	const render = (context) => tools.schedule_task.renderResult(result, {}, theme, context).text;
	assert.equal(render({ isError: true }), "<error>✗ Could not parse scheduled time");
	assert.equal(render({ isError: false }), "<success>✓ Could not parse scheduled time");
	assert.equal(render(undefined), "<success>✓ Could not parse scheduled time");
});

test("the id of list_scheduled_tasks is described as the filter it is", async (t) => {
	const h = await (await sharedState(t)).open();
	await h.start();
	const { details: { task } } = await h.call("schedule_task", { action: "notify", message: "one", schedule: "1h" });
	await h.call("schedule_task", { action: "notify", message: "two", schedule: "1h" });
	await h.call("manage_scheduled_task", { action: "disable", id: task.id });
	const listed = await h.call("list_scheduled_tasks", { id: task.id });
	assert.deepEqual(Array.from(listed.details.tasks, ({ message }) => message), ["one"], "only that task, even if inactive");
	assert.match(listed.content[0].text, /disabled/);
	const { description } = h.tools.list_scheduled_tasks.parameters.properties.id;
	assert.match(description, /only .*inactive.*includeHistory/);
});

test("rescheduling a finished task says that it will not run until it is enabled", async (t) => {
	for (const status of ["fired", "failed", "cancelled"]) {
		const task = makeTask({ due: -1000 });
		Object.assign(task, { status, enabled: false });
		const h = await (await sharedState(t, { tasks: [task] })).open();
		await h.start();
		const update = async (updates) => (await h.call("manage_scheduled_task", { action: "update", id: task.id, ...updates })).content[0].text;
		assert.equal(await update({ schedule: "2h" }),
			`update scheduled task ${task.id}. The task is finished (${status}) and will not run; pass enabled: true to run it again.`);
		assert.equal(await update({ schedule: "2h", enabled: true }), `update scheduled task ${task.id}`);
	}
});

test("a cwd task is scoped to the session's directory, whatever directory its command uses", async (t) => {
	const created = [];
	const updated = [];
	const modules = {
		"./scheduler-core.cjs": (core) => ({
			createScheduledTask(input, ...rest) { created.push(input); return core.createScheduledTask(input, ...rest); },
			updateScheduledTask(tasks, id, updates, ...rest) { updated.push(updates); return core.updateScheduledTask(tasks, id, updates, ...rest); },
		}),
	};
	const h = await (await sharedState(t)).open({ modules });
	await h.start();
	const add = (input) => h.call("schedule_task", { action: "shell", command: "ls", schedule: "1h", ...input });
	await add({ scope: "cwd", cwd: "/elsewhere" });
	const { details: { task } } = await add({ scope: "global", cwd: "/elsewhere" });
	assert.equal(created[0].scopeCwd, ROOT);
	assert.equal(created[0].cwd, "/elsewhere");
	assert.equal("scopeCwd" in created[1], false);
	await h.call("manage_scheduled_task", { action: "update", id: task.id, name: "renamed" });
	await h.call("manage_scheduled_task", { action: "update", id: task.id, scope: "cwd" });
	assert.equal("scopeCwd" in updated[0], false);
	assert.equal(updated[1].scopeCwd, ROOT);
});

test("/schedule and /remind hand their text to the parser with its whitespace", async (t) => {
	const parsed = [];
	const modules = {
		"./scheduler-core.cjs": (core) => ({
			splitScheduleCommand(args, now) { parsed.push(args); return core.splitScheduleCommand(args, now); },
		}),
	};
	const h = await (await sharedState(t)).open({ modules });
	h.context.ui = { notify() {} };
	await h.start();
	await h.commands.schedule.handler("prompt 1h ::  a\n\n    b ", h.context);
	await h.commands.remind.handler("1h  a\n    b", h.context);
	assert.deepEqual(parsed, ["prompt 1h ::  a\n\n    b ", "notify 1h  a\n    b"]);
});

test("unterminated control sequences in long output do not block Pi", async (t) => {
	const h = await (await sharedState(t)).open();
	const theme = { fg: (_color, text) => text, bold: (text) => text };
	const render = (content, details = {}, options = {}) => h.messageRenderers["scheduled-task"]({ content, details }, options, theme).text;
	for (const introducer of ["\x90", "\x98", "\x9d", "\x9e", "\x9f", "\x1b]", "\x9b", "\x1b["]) {
		const startedAt = Date.now();
		assert.match(render(`${introducer.repeat(60_000)}end`), /nd$/);
		assert.ok(Date.now() - startedAt < 1000, `${JSON.stringify(introducer)} took ${Date.now() - startedAt} ms`);
	}
	assert.match(render("a\x9d0;title\x9cb"), / ab$/);
	const expanded = render("x", { task: { command: "\x9b2Jls\x7f" } }, { expanded: true });
	assert.match(expanded, /"command": "ls"/);
	assert.doesNotMatch(expanded, /[\x7f-\x9f]/);
});

test("updating a finished task names all that it needs to run again", async (t) => {
	const past = new Date(Date.now() - 60_000).toISOString();
	for (const [kind, changes, needs, updates] of [
		["a past date", { schedule: past }, "set a new schedule", { schedule: "2h" }],
		["no runs left", { type: "interval", schedule: "5m", maxRuns: 1, runCount: 1 }, "raise maxRuns", { maxRuns: 2 }],
		["no occurrence left", { type: "cron", schedule: "0 0 9 1 1 * 2025", status: "failed" }, "set a new schedule", { schedule: "0 9 * * *" }],
		["expired", { type: "interval", schedule: "5m", expiresAt: past }, "renew expiresIn", { expiresIn: "1d" }],
		["both", { schedule: past, maxRuns: 1, runCount: 1 }, "set a new schedule, raise maxRuns", { schedule: "2h", maxRuns: 2 }],
	]) {
		const task = Object.assign(makeTask({ due: -1000 }), { status: "fired", enabled: false, ...changes });
		const h = await (await sharedState(t, { tasks: [task] })).open();
		await h.start();
		const update = async (values) => (await h.call("manage_scheduled_task", { action: "update", id: task.id, ...values })).content[0].text;
		assert.equal(await update({ message: "new" }),
			`update scheduled task ${task.id}. The task is finished (${task.status}) and will not run; ${needs} and pass enabled: true to run it again.`, kind);
		assert.equal(await update({ ...updates, enabled: true }), `update scheduled task ${task.id}`, kind);
	}
});

test("a wake that 0.11.1 saved with control codes reaches the agent without them", async (t) => {
	const wake = { action: "shell", attemptId: "a", taskId: "t", sessionFile: SESSION, pid: DEAD_PID, createdAt: new Date().toISOString(), content: "\x1b[31mred\x1b]0;title\x07" };
	const shared = await sharedState(t, { pendingWakes: [wake] });
	const h = await shared.open();
	await h.start();
	await until(() => h.turns().length === 1, "the wake is sent");
	assert.deepEqual(h.turns(), ["red"]);
});

test("the shell output truncation notice counts all omitted characters", async (t) => {
	const stdout = "x".repeat(12_001);
	const { h } = await runShell(t, { stdout });
	const [, head, omitted, tail] = h.turns()[0].match(/(x+)\n\n\[\.\.\. truncated (\d+) characters \.\.\.\]\n\n(x+)/);
	assert.equal(head.length + Number(omitted) + tail.length, stdout.length);
});

test("a legacy shell exit code cannot send control sequences to the terminal", async (t) => {
	const h = await (await sharedState(t)).open();
	const details = { kind: "shell-wake", code: "1\x1b[2J" };
	const { text } = h.messageRenderers["scheduled-task"]({ content: "", details }, {}, theme);
	assert.doesNotMatch(text, CONTROL);
	assert.match(text, /exit 1/);
});
