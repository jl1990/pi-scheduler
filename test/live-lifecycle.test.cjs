"use strict";

// Pi builds a new scheduler instance on /reload, and its context looks idle
// while it prepares a prompt. The unit harness does neither by itself, so these
// run the installed Pi. No model provider is contacted (see startLivePi).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { until } = require("./helpers/runtime-harness.cjs");
const { startLivePi } = require("./helpers/live-pi-session.cjs");
const core = require("../extensions/scheduler/scheduler-core.cjs");

const live = process.env.PI_SCHEDULER_LIVE_TESTS === "1";
const opts = live ? {} : { skip: "set PI_SCHEDULER_LIVE_TESTS=1 to run installed-Pi lifecycle tests" };
const REFRESHED = 12_000; // a wake saved after a reload waits for the next 5 s refresh

const readState = (pi) => JSON.parse(fs.readFileSync(pi.stateFile, "utf8"));
const lastRun = (pi) => readState(pi).tasks[0].history?.at(-1);

// The tools of the instance that is running now; pi.tool() keeps the first one's.
function call(pi, name, params) {
	const { definition } = pi.session.extensionRunner.getAllRegisteredTools().find((tool) => tool.definition.name === name);
	return definition.execute("live", params, undefined, undefined, pi.session.extensionRunner.createContext());
}

function recordRuns(t, session) {
	const runs = [];
	const prompt = session.agent.prompt.bind(session.agent);
	t.mock.method(session.agent, "prompt", (messages) => {
		runs.push(messages.map((message) => (typeof message.content === "string" ? message.content
			: (message.content ?? []).map((part) => part.text ?? "").join(""))).join("\n"));
		return prompt(messages);
	});
	return runs;
}

test("real Pi: cancelling after /reload stops the command that the previous instance started", opts, async () => {
	const pi = await startLivePi({ persistent: true });
	try {
		const counter = path.join(pi.cwd, "counter");
		const { details: { task } } = await call(pi, "schedule_task", {
			action: "shell", schedule: "0.05s", wakeOn: "always", followUpPrompt: "look",
			command: `for i in $(seq 1 100); do echo $i > ${counter}; sleep 0.1; done`,
		});
		await until(() => fs.existsSync(counter), "command started");
		await pi.session.reload();
		assert.equal(readState(pi).tasks[0].status, "running", "the reload does not disturb it");
		await call(pi, "cancel_scheduled_task", { id: task.id });
		await until(() => lastRun(pi)?.outcome.status === "cancelled", "recorded as cancelled");
		const count = fs.readFileSync(counter, "utf8");
		await new Promise((resolve) => setTimeout(resolve, 400));
		assert.equal(fs.readFileSync(counter, "utf8"), count, "the command no longer runs");
	} finally { await pi.close(); }
});

test("real Pi: the wake of a command that was running at /reload arrives once afterwards", opts, async (t) => {
	const pi = await startLivePi({ persistent: true });
	try {
		const runs = recordRuns(t, pi.session);
		await call(pi, "schedule_task", { action: "shell", schedule: "0.05s", command: "sleep 1; echo finished", wakeOn: "always", followUpPrompt: "look" });
		await until(() => readState(pi).tasks[0].status === "running", "command started");
		await pi.session.reload();
		await until(() => lastRun(pi)?.wakeDisposition === "delivered", "delivered after the reload", REFRESHED);
		await until(() => pi.session.isIdle, "wake turn finished");
		assert.equal(runs.length, 1);
		assert.match(runs[0], /finished[\s\S]*look/);
		assert.deepEqual(readState(pi).pendingWakes, []);
	} finally { await pi.close(); }
});

test("real Pi: a wake held at /reload arrives once afterwards, behind the prompt that Pi was preparing", opts, async (t) => {
	const pi = await startLivePi({ persistent: true, extraExtensions: [path.join(__dirname, "fixtures/slow-input.ts")] });
	let release;
	globalThis.__schedulerTestInput = () => new Promise((resolve) => { release = resolve; });
	try {
		const runs = recordRuns(t, pi.session);
		// Pi does not reload during a turn, so hold the wake with a prompt it is still preparing.
		const prompt = pi.session.prompt("typed text");
		prompt.catch(() => {}); // reported by the await below
		await until(() => release, "prompt being prepared");
		await call(pi, "schedule_task", { action: "shell", schedule: "0.05s", command: "true", wakeOn: "always", followUpPrompt: "held wake" });
		await until(() => lastRun(pi)?.wakeDisposition === "pending", "wake held");
		await pi.session.reload();
		await new Promise((resolve) => setTimeout(resolve, 6000)); // past the next refresh
		assert.deepEqual(runs, [], "a turn now would make Pi reject the prompt");
		release();
		await prompt;
		await until(() => lastRun(pi)?.wakeDisposition === "delivered", "delivered after the reload", REFRESHED);
		await until(() => pi.session.isIdle, "turns finished");
		assert.equal(runs.length, 2);
		assert.match(runs[0], /typed text/);
		assert.match(runs[1], /held wake/);
	} finally {
		globalThis.__schedulerTestInput = undefined;
		release?.();
		await pi.close();
	}
});

test("real Pi: a wake does not make Pi reject the prompt that it is preparing", opts, async (t) => {
	const pi = await startLivePi({ persistent: true, extraExtensions: [path.join(__dirname, "fixtures/slow-input.ts")] });
	let release;
	globalThis.__schedulerTestInput = () => new Promise((resolve) => { release = resolve; });
	try {
		const runs = recordRuns(t, pi.session);
		const prompt = pi.session.prompt("typed text");
		prompt.catch(() => {}); // reported by the await below
		await until(() => release, "prompt being prepared");
		assert.equal(pi.session.isIdle, true, "Pi does not count this as busy");
		await call(pi, "schedule_task", { action: "prompt", schedule: "0.05s", prompt: "scheduled wake" });
		await new Promise((resolve) => setTimeout(resolve, 500));
		assert.equal(lastRun(pi), undefined, "not used up while it waits");
		release();
		await prompt;
		await until(() => lastRun(pi)?.wakeDisposition === "delivered", "delivered after the user's turn");
		await until(() => pi.session.isIdle, "turns finished");
		assert.equal(runs.length, 2);
		assert.match(runs[0], /typed text/);
		assert.match(runs[1], /scheduled wake/);
	} finally {
		globalThis.__schedulerTestInput = undefined;
		release?.();
		await pi.close();
	}
});

for (const mode of ["tui", "rpc"]) {
	test(`real Pi: a wake pending at launch arrives after a few seconds without a prompt (${mode})`, opts, async (t) => {
		let runs;
		let launched;
		const pi = await startLivePi({
			mode,
			persistent: true,
			beforeBind({ session, stateFile, cwd }) {
				runs = recordRuns(t, session);
				const task = core.createScheduledTask({
					action: "prompt", schedule: "1s", prompt: "overdue wake", cwd, sessionFile: session.sessionManager.getSessionFile(),
				}, new Date(Date.now() - 60_000));
				fs.writeFileSync(stateFile, JSON.stringify({ version: 1, tasks: [task] }));
				launched = Date.now();
			},
		});
		try {
			await new Promise((resolve) => setTimeout(resolve, 1000));
			assert.equal(lastRun(pi), undefined, "not used up while it waits for a prompt");
			assert.equal(runs.length, 0);
			await until(() => runs.length > 0, "wake sent", 10_000);
			const waited = Date.now() - launched;
			assert.ok(waited >= 2900 && waited < 8000, `waited ${waited} ms`);
			await until(() => lastRun(pi)?.wakeDisposition === "delivered", "delivered");
			await until(() => pi.session.isIdle, "turn finished");
			assert.equal(runs.length, 1);
			assert.match(runs[0], /overdue wake/);
		} finally { await pi.close(); }
	});
}

test("real Pi: command output reaches the agent and the terminal without control codes", opts, async (t) => {
	const pi = await startLivePi({ persistent: true });
	try {
		const messages = [];
		pi.session.subscribe((event) => { if (event.type === "message_start" && event.message.role === "custom") messages.push(event.message); });
		await call(pi, "schedule_task", {
			action: "shell", schedule: "0.05s", wakeOn: "always", followUpPrompt: "look",
			command: String.raw`printf '\033[?25l\033[2Jclean\033[0m\033]0;title\007 text\n'; printf '\033[31mbad\rworse\n' >&2; exit 1`,
		});
		await until(() => messages.length === 1, "wake");
		// The command itself is quoted in the message, as plain text.
		assert.match(messages[0].content, /STDOUT:\n```\nclean text\n/);
		assert.match(messages[0].content, /STDERR:\n```\nbad\nworse\n/);
		const render = pi.runner.getMessageRenderer("scheduled-task");
		const theme = { fg: (_color, text) => text, bold: (text) => text };
		for (const expanded of [false, true]) {
			assert.doesNotMatch(render(messages[0], { expanded }, theme).render(100).join("\n"), /[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
		}
		await until(() => pi.session.isIdle, "wake turn finished");
	} finally { await pi.close(); }
});

test("real Pi: a failed schedule_task call is drawn as an error", opts, async () => {
	const pi = await startLivePi();
	try {
		const { pathToFileURL } = require("node:url");
		const load = (file) => import(pathToFileURL(path.join(pi.codingAgent, "dist/modes/interactive", file)));
		const { ToolExecutionComponent } = await load("components/tool-execution.js");
		(await load("theme/theme.js")).initTheme("dark");
		const { definition } = pi.runner.getAllRegisteredTools().find((tool) => tool.definition.name === "schedule_task");
		const draw = (isError) => {
			const component = new ToolExecutionComponent("schedule_task", "id", { action: "notify" }, {}, definition, { requestRender() {} }, pi.cwd);
			component.updateResult({ content: [{ type: "text", text: "the result" }], isError });
			return component.render(80).join("\n");
		};
		assert.match(draw(true), /✗/);
		assert.doesNotMatch(draw(true), /✓/);
		assert.match(draw(false), /✓/);
	} finally { await pi.close(); }
});
