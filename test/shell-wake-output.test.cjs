const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const { controlledTimers, harness } = require("./helpers/runtime-harness.cjs");

function fakeTheme() {
	return {
		fg: (color, text) => `<${color}>${text}</${color}>`,
		bold: (text) => `<b>${text}</b>`,
	};
}

function stripTags(text) {
	return text.replace(/<\/?[a-z]+>/g, "");
}

async function runShellWake({ taskInput, execResult, sandboxOptions, setupRuntime }) {
	const timers = controlledTimers();
	const runtime = await harness(
		__dirname + "/..",
		async () => execResult,
		{ ...timers.sandbox, ...sandboxOptions },
	);
	try {
		await runtime.start();
		if (setupRuntime) setupRuntime(runtime);
		await runtime.call("schedule_task", {
			type: "once",
			schedule: "0.02s",
			action: "shell",
			command: "echo hi",
			wakeOn: "always",
			followUpPrompt: "Review the result.",
			...taskInput,
		});
		await timers.runNext(runtime);
		return {
			messages: runtime.messages,
			userMessages: runtime.userMessages,
			renderer: runtime.messageRenderers["scheduled-task"],
		};
	} finally {
		await runtime.close();
	}
}

test("clean shell wake sends one compact message and renders collapsed/expanded views", async () => {
	const { messages, renderer } = await runShellWake({
		taskInput: {
			name: "Check CI",
			command: "gh run view 12345 --json status,conclusion",
			followUpPrompt: "Report the CI result.",
		},
		execResult: { code: 0, stdout: "completed / success\n", stderr: "", killed: false },
	});

	assert.equal(messages.length, 1);
	assert.equal(messages.some(({ message }) => message.content.includes("finished with exit code")), false);

	const { message, options } = messages[0];
	assert.equal(options.triggerTurn, true);
	assert.equal(options.deliverAs, "followUp");
	assert.equal(message.details.kind, "shell-wake");

	assert.match(message.content, /^\[Scheduled task task_[a-z0-9_]+\] Check CI\n/);
	assert.match(message.content, /Command: gh run view 12345 --json status,conclusion/);
	assert.equal(message.content.split("gh run view 12345 --json status,conclusion").length - 1, 1);
	assert.match(message.content, /STDOUT:\n```\ncompleted \/ success\n\n```/);
	assert.match(message.content, /Follow-up instruction:\nReport the CI result\.$/);

	assert.doesNotMatch(message.content, /Action:|Type:|Schedule:|Scheduled for:|CWD:/);
	assert.doesNotMatch(message.content, /Exit code:|Timed out\/killed:|STDERR:/);

	assert.equal(typeof renderer, "function");

	const collapsed = renderer(message, {
		expanded: false,
		keyHint: (_key, desc) => `ctrl+o ${desc}`,
	}, fakeTheme());
	const collapsedPlain = stripTags(collapsed.text);
	assert.equal(
		collapsedPlain,
		"scheduled Check CI · exit 0 (ctrl+o to expand)\nReport the CI result.",
	);
	assert.doesNotMatch(collapsedPlain, /gh run view|completed \/ success/);

	const collapsedNoHint = renderer(message, { expanded: false }, fakeTheme());
	assert.equal(
		stripTags(collapsedNoHint.text),
		"scheduled Check CI · exit 0\nReport the CI result.",
	);

	const expanded = renderer(message, { expanded: true }, fakeTheme());
	const expandedPlain = stripTags(expanded.text);
	assert.match(expandedPlain, /^scheduled \[Scheduled task task_[a-z0-9_]+\] Check CI\n/);
	assert.match(expandedPlain, /Command: gh run view 12345 --json status,conclusion/);
	assert.match(expandedPlain, /completed \/ success/);
	assert.doesNotMatch(expandedPlain, /"kind": "shell-wake"/);
});

test("clean shell wake omits empty stdout and includes custom cwd only when different", async () => {
	const customCwd = path.join(os.tmpdir(), "pi-sched-custom-cwd");
	const { messages, renderer } = await runShellWake({
		taskInput: {
			command: "test -f ready.flag",
			cwd: customCwd,
			followUpPrompt: "Continue the rollout.",
		},
		execResult: { code: 0, stdout: "", stderr: "", killed: false },
	});

	assert.equal(messages.length, 1);
	const { message } = messages[0];
	assert.match(message.content, /^\[Scheduled task task_[a-z0-9_]+\]\nCommand: test -f ready\.flag\nCWD: /);
	assert.ok(message.content.includes(`CWD: ${customCwd}`));
	assert.doesNotMatch(message.content, /STDOUT:|STDERR:|Exit code:|Timed out\/killed:/);

	const collapsedPlain = stripTags(renderer(message, { expanded: false }, fakeTheme()).text);
	assert.match(collapsedPlain, /^scheduled task_[a-z0-9_]+ · exit 0\nContinue the rollout\.$/);
});

test("failing shell wake always prints exit code and stderr in prompt and collapsed render", async () => {
	const { messages, renderer } = await runShellWake({
		taskInput: {
			name: "Run tests",
			command: "npm test",
			followUpPrompt: "Diagnose the test failure.",
		},
		execResult: { code: 2, stdout: "1 failing\n", stderr: "AssertionError: expected 1 to equal 2\n", killed: false },
	});

	assert.equal(messages.length, 1);
	const { message } = messages[0];
	assert.match(message.content, /Exit code: 2/);
	assert.doesNotMatch(message.content, /Timed out\/killed:/);
	assert.match(message.content, /STDOUT:\n```\n1 failing\n\n```/);
	assert.match(message.content, /STDERR:\n```\nAssertionError: expected 1 to equal 2\n\n```/);

	const collapsed = renderer(message, { expanded: false }, fakeTheme());
	assert.match(collapsed.text, /<error>exit 2<\/error>/);
	assert.match(collapsed.text, /<error>stderr:<\/error>/);
	assert.equal(
		stripTags(collapsed.text),
		"scheduled Run tests · exit 2\nstderr:\n  AssertionError: expected 1 to equal 2\nDiagnose the test failure.",
	);

	const expanded = renderer(message, { expanded: true }, fakeTheme());
	assert.match(stripTags(expanded.text), /Exit code: 2/);
	assert.match(stripTags(expanded.text), /AssertionError: expected 1 to equal 2/);
});

test("timed-out or killed shell wake always prints timeout status", async () => {
	const { messages, renderer } = await runShellWake({
		taskInput: {
			name: "Long build",
			command: "make all",
			followUpPrompt: "Check why the build timed out.",
		},
		execResult: { code: null, stdout: "", stderr: "", killed: true },
	});

	assert.equal(messages.length, 1);
	const { message } = messages[0];
	assert.match(message.content, /Timed out\/killed: true/);
	assert.doesNotMatch(message.content, /Exit code:/);

	const collapsed = renderer(message, { expanded: false }, fakeTheme());
	assert.match(collapsed.text, /<error>timed out\/killed<\/error>/);
	assert.equal(
		stripTags(collapsed.text),
		"scheduled Long build · timed out/killed\nCheck why the build timed out.",
	);

	const withCode = await runShellWake({
		taskInput: {
			name: "Killed build",
			command: "make all",
			followUpPrompt: "Inspect the killed build.",
		},
		execResult: { code: 143, stdout: "", stderr: "Terminated\n", killed: true },
	});

	const msgWithCode = withCode.messages[0].message;
	assert.match(msgWithCode.content, /Exit code: 143/);
	assert.match(msgWithCode.content, /Timed out\/killed: true/);
	const collapsedWithCode = withCode.renderer(msgWithCode, { expanded: false }, fakeTheme());
	assert.match(collapsedWithCode.text, /<error>timed out\/killed \(exit 143\)<\/error>/);
	assert.match(stripTags(collapsedWithCode.text), /stderr:\n  Terminated/);
});

test("clean exit 0 with non-empty stderr keeps stderr in prompt and previews it collapsed", async () => {
	const longStderr = ["warn line 1", "warn line 2", "warn line 3", "warn line 4", "warn line 5"].join("\n");
	const { messages, renderer } = await runShellWake({
		taskInput: {
			name: "Lint",
			command: "npm run lint",
			followUpPrompt: "Check the warnings.",
		},
		execResult: { code: 0, stdout: "ok\n", stderr: longStderr, killed: false },
	});

	assert.equal(messages.length, 1);
	const { message } = messages[0];
	assert.doesNotMatch(message.content, /Exit code:|Timed out\/killed:/);
	assert.match(message.content, /STDERR:\n```\nwarn line 1\nwarn line 2\nwarn line 3\nwarn line 4\nwarn line 5\n```/);

	const collapsed = renderer(message, { expanded: false }, fakeTheme());
	assert.match(collapsed.text, /<warning>stderr:<\/warning>/);
	assert.equal(
		stripTags(collapsed.text),
		[
			"scheduled Lint · exit 0",
			"stderr:",
			"  warn line 1",
			"  warn line 2",
			"  warn line 3",
			"  ... (2 more lines)",
			"Check the warnings.",
		].join("\n"),
	);

	const expanded = renderer(message, { expanded: true }, fakeTheme());
	assert.match(stripTags(expanded.text), /warn line 5/);
});

test("non-waking shell run with quiet: false records the passive completion message", async () => {
	const { messages } = await runShellWake({
		taskInput: {
			name: "Verbose ping",
			command: "echo ok",
			wakeOn: "never",
			quiet: false,
			followUpPrompt: undefined,
		},
		execResult: { code: 0, stdout: "ok\n", stderr: "", killed: false },
	});

	assert.equal(messages.length, 1);
	assert.equal(messages[0].options.triggerTurn, false);
	assert.match(messages[0].message.content, /finished with exit code 0: echo ok/);
});

test("failed wake delivery falls back to recording the passive completion message", async () => {
	const { messages } = await runShellWake({
		taskInput: {
			name: "Check CI",
			command: "echo ok",
			wakeOn: "always",
			followUpPrompt: "Report status.",
		},
		execResult: { code: 0, stdout: "ok\n", stderr: "", killed: false },
		setupRuntime: (runtime) => {
			runtime.wakes.push = () => { throw new Error("wake queue rejected"); };
		},
	});

	assert.equal(messages.length, 1);
	assert.equal(messages[0].options.triggerTurn, false);
	assert.match(messages[0].message.content, /finished with exit code 0: echo ok/);
});

async function runHeldShellWake({ failDelivery = false, failFallback = false } = {}) {
	const timers = controlledTimers();
	const runtime = await harness(__dirname + "/..", async () => ({ code: 0, stdout: "ok\n", stderr: "", killed: false }), timers.sandbox);
	let idle = false;
	runtime.context.isIdle = () => idle;
	try {
		await runtime.start();
		await runtime.call("schedule_task", {
			type: "once", schedule: "0.02s", action: "shell", name: "Check CI",
			command: "echo ok", wakeOn: "always", followUpPrompt: "Report status.",
		});
		await timers.runNext(runtime);
		const whileBusy = [...runtime.messages];
		if (failDelivery) runtime.wakes.push = () => { throw new Error("wake queue rejected"); };
		if (failFallback) runtime.messages.push = () => { throw new Error("transcript rejected"); };
		idle = true;
		await runtime.events.agent_settled({ aborted: true }, runtime.context);
		await timers.runNext(runtime);
		return { whileBusy, messages: runtime.messages, tasks: await runtime.tasks() };
	} finally {
		await runtime.close();
	}
}

test("a shell wake held during a busy turn shows its result once, as the compact wake", async () => {
	const { whileBusy, messages, tasks } = await runHeldShellWake();

	assert.deepEqual(whileBusy, [], "nothing reaches the transcript while the wake is held");
	assert.equal(messages.length, 1);
	assert.equal(messages[0].options.triggerTurn, true);
	assert.equal(messages[0].message.details.kind, "shell-wake", "released Pi gets details for the collapsed view");
	assert.match(messages[0].message.content, /^\[Scheduled task task_[a-z0-9_]+\] Check CI\nCommand: echo ok\n/);
	assert.equal(messages.some(({ message }) => message.content.includes("finished with exit code")), false);
	assert.equal(tasks[0].history[0].wakeDisposition, "delivered");
});

test("a held shell wake that fails to deliver falls back to the passive completion message", async () => {
	const { messages, tasks } = await runHeldShellWake({ failDelivery: true });

	const passive = messages.filter(({ message }) => message.content.includes("finished with exit code 0: echo ok"));
	assert.equal(passive.length, 1, "the command result is not silently missing from the transcript");
	assert.equal(passive[0].options.triggerTurn, false);
	assert.equal(tasks[0].history[0].wakeDisposition, "failed");
});

test("a held shell wake whose fallback message also fails is still recorded as failed", async () => {
	const { messages, tasks } = await runHeldShellWake({ failDelivery: true, failFallback: true });

	assert.equal(messages.length, 0);
	assert.equal(tasks[0].history[0].wakeDisposition, "failed");
	assert.match(tasks[0].history[0].wakeError, /wake queue rejected/);
});
