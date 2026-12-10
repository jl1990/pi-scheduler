const test = require("node:test");
const assert = require("node:assert/strict");
const { harness, until, controlledTimers } = require("./helpers/runtime-harness.cjs");

const ROOT = __dirname + "/..";
const theme = { fg: (color, text) => `<${color}>${text}</${color}>`, bold: (text) => text };
const plain = (text) => text.replace(/<\/?[a-z]+>/g, "");
const triggeredTurns = (runtime) => runtime.messages.filter(({ options }) => options?.triggerTurn);

async function withRuntime(exec, run, sandbox) {
	const runtime = await harness(ROOT, exec, sandbox);
	try {
		await runtime.start();
		return await run(runtime);
	} finally {
		await runtime.close();
	}
}

async function shellWake(execResult, taskInput = {}) {
	const timers = controlledTimers();
	return withRuntime(async () => execResult, async (runtime) => {
		await runtime.call("schedule_task", {
			action: "shell", schedule: "0.02s", command: "check", wakeOn: "always", followUpPrompt: "Review it.", ...taskInput,
		});
		await timers.runNext(runtime);
		const [wake] = triggeredTurns(runtime);
		return { wake: wake.message, render: runtime.messageRenderers["scheduled-task"] };
	}, timers.sandbox);
}

test("non-shell scheduled messages render their text, and their details only when expanded", async () => {
	await withRuntime(async () => ({ code: 0 }), async (runtime) => {
		const render = runtime.messageRenderers["scheduled-task"];
		const message = { content: "🔔 Stand up", details: { task: { id: "task_1" } } };
		assert.equal(plain(render(message, { expanded: false }, theme).text), "scheduled 🔔 Stand up");
		assert.equal(plain(render(message, { expanded: true }, theme).text), `scheduled 🔔 Stand up\n${JSON.stringify(message.details, null, 2)}`);
		assert.equal(plain(render({ content: "⏰ Ping" }, { expanded: true }, theme).text), "scheduled ⏰ Ping");
	});
});

test("collapsed shell wake falls back to the task id or 'shell' and tolerates missing content and details", async () => {
	await withRuntime(async () => ({ code: 0 }), async (runtime) => {
		const render = runtime.messageRenderers["scheduled-task"];
		const byId = render({ content: undefined, details: { kind: "shell-wake", taskId: "task_9", code: 0 } }, { expanded: false }, theme);
		assert.equal(plain(byId.text), "scheduled task_9 · exit 0", "no key hint when Pi offers none");
		const bare = render({ content: 42, details: { kind: "shell-wake", code: 0 } }, { expanded: false }, theme);
		assert.equal(plain(bare.text), "scheduled shell · exit 0");
		const expanded = render({ content: 42, details: { kind: "shell-wake" } }, { expanded: true }, theme);
		assert.equal(plain(expanded.text), "scheduled 42");
	});
});

test("a shell result without an exit code is reported as unknown and highlighted as a failure", async () => {
	const { wake, render } = await shellWake({ code: null, killed: false, stdout: "", stderr: "" });
	assert.match(wake.content, /\nExit code: unknown\n/);
	assert.doesNotMatch(wake.content, /Timed out\/killed/);
	assert.equal(render(wake, { expanded: false }, theme).text.split("\n")[0].includes("<error>exit unknown</error>"), true);
});

test("a killed shell result with a non-zero code shows both in the collapsed status", async () => {
	const { wake, render } = await shellWake({ code: 137, killed: true, stdout: "", stderr: "" });
	assert.match(wake.content, /Exit code: 137\nTimed out\/killed: true/);
	assert.match(plain(render(wake, { expanded: false }, theme).text), /^scheduled task_\S+ · timed out\/killed \(exit 137\)/);
});

test("missing stdout and stderr are treated as empty output", async () => {
	const { wake } = await shellWake({ code: 0, killed: false });
	assert.doesNotMatch(wake.content, /STDOUT:|STDERR:/);
	assert.equal(wake.details.stderrPreview, undefined);
});

test("collapsed stderr preview keeps three lines, shortens long ones and counts the rest", async () => {
	const long = "x".repeat(250);
	const many = await shellWake({ code: 1, killed: false, stdout: "", stderr: [long, "b", "c", "d", "e"].join("\n") });
	assert.deepEqual(many.wake.details.stderrPreview.split("\n"), [`${"x".repeat(197)}...`, "b", "c", "... (2 more lines)"]);
	const oneMore = await shellWake({ code: 1, killed: false, stdout: "", stderr: "a\nb\nc\nd" });
	assert.equal(oneMore.wake.details.stderrPreview.split("\n").at(-1), "... (1 more line)");
	// The full stderr still reaches the agent.
	assert.match(many.wake.content, /STDERR:\n```\nx{250}\nb\nc\nd\ne\n```/);
});

test("very long shell output is truncated in the middle for the agent", async () => {
	const stdout = `HEAD${"a".repeat(30_000)}TAIL`;
	const { wake } = await shellWake({ code: 0, killed: false, stdout, stderr: "" });
	assert.match(wake.content, /HEAD/);
	assert.match(wake.content, /TAIL/);
	assert.match(wake.content, /\[\.\.\. truncated \d+ characters \.\.\.\]/);
	assert.ok(wake.content.length < stdout.length);
});

test("a wake that completes while idle but behind a held wake waits its turn instead of jumping the queue", async () => {
	let idle = false;
	const outputs = ["first", "second"];
	await withRuntime(async () => ({ code: 0, stdout: outputs.shift(), stderr: "" }), async (runtime) => {
		runtime.context.isIdle = () => idle;
		await runtime.call("schedule_task", { action: "shell", schedule: "0.02s", command: "a", wakeOn: "always", followUpPrompt: "A" });
		await until(async () => (await runtime.tasks())[0]?.history?.length === 1, "first held");
		await runtime.settle();

		// Pi becomes idle but has not emitted agent_settled yet; a second wake completes.
		idle = true;
		await runtime.call("schedule_task", { action: "shell", schedule: "0.02s", command: "b", wakeOn: "always", followUpPrompt: "B" });
		await until(() => triggeredTurns(runtime).length === 1, "held wake drained when idle");
		assert.match(triggeredTurns(runtime)[0].message.content, /first/, "the held wake goes first");

		await runtime.events.agent_settled({ aborted: false }, runtime.context);
		await until(() => triggeredTurns(runtime).length === 2, "second wake after the first turn settles");
		assert.match(triggeredTurns(runtime)[1].message.content, /second/);
	});
});

test("a settle event that arrives while held wakes are draining schedules another drain", async () => {
	let idle = false;
	await withRuntime(async () => ({ code: 0, stdout: "ok", stderr: "" }), async (runtime) => {
		runtime.context.isIdle = () => idle;
		for (const name of ["one", "two"]) {
			await runtime.call("schedule_task", { action: "shell", schedule: "0.02s", command: name, wakeOn: "always", followUpPrompt: name });
		}
		await until(async () => (await runtime.tasks()).every((task) => task.history?.length === 1), "both held");
		await runtime.settle();

		// Delivering the first wake makes Pi settle again immediately (its turn
		// ended at once); that settle arrives while the scheduler is still draining.
		const send = runtime.messages.push.bind(runtime.messages);
		let reentered = false;
		runtime.messages.push = (entry) => {
			const length = send(entry);
			if (entry.options?.triggerTurn && !reentered) {
				reentered = true;
				runtime.events.agent_settled({ aborted: false }, runtime.context);
			}
			return length;
		};
		idle = true;
		await runtime.events.agent_settled({ aborted: false }, runtime.context);
		await until(() => triggeredTurns(runtime).length === 2, "re-requested drain delivers the second wake");
		// Both tasks are due at once, so they may complete (and queue) in either order.
		assert.deepEqual(triggeredTurns(runtime).map(({ message }) => message.content.match(/Follow-up instruction:\n(\w+)/)[1]).sort(), ["one", "two"]);
	});
});
