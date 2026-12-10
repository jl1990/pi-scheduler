const test = require("node:test");
const assert = require("node:assert/strict");
const { harness, controlledTimers } = require("./helpers/runtime-harness.cjs");

for (const action of ["shell", "prompt"]) {
	test(`scheduled ${action} uses a visible custom follow-up while idle`, async () => {
		const timers = controlledTimers();
		const runtime = await harness(__dirname + "/..", async () => ({ code: 0, stdout: "test output", stderr: "" }), timers.sandbox);
		runtime.context.isIdle = () => true;
		try {
			await runtime.start();
			await runtime.call("schedule_task", {
				action, schedule: "0.02s",
				...(action === "shell"
					? { command: "check", wakeOn: "always", followUpPrompt: "Inspect the output" }
					: { prompt: "Inspect the output" }),
			});
			await timers.runNext(runtime);
			const triggered = runtime.messages.filter(({ options }) => options.triggerTurn);
			assert.equal(triggered.length, 1);
			assert.equal(runtime.userMessages.length, 0, "scheduler wakes are not user input on a patched Pi");
			assert.equal(triggered[0].message.customType, "scheduled-task");
			assert.equal(triggered[0].message.display, true);
			assert.equal(triggered[0].options.deliverAs, "followUp");
			assert.match(triggered[0].message.content, /Inspect the output/);
			if (action === "shell") assert.match(triggered[0].message.content, /test output/);
		} finally {
			await runtime.close();
		}
	});

	test(`scheduled ${action} holds its wake while busy and delivers once the turn settles`, async () => {
		const timers = controlledTimers();
		const runtime = await harness(__dirname + "/..", async () => ({ code: 0, stdout: "test output", stderr: "" }), timers.sandbox);
		let idle = false;
		runtime.context.isIdle = () => idle;
		try {
			await runtime.start();
			await runtime.call("schedule_task", {
				action, schedule: "0.02s",
				...(action === "shell"
					? { command: "check", wakeOn: "always", followUpPrompt: "Inspect the output" }
					: { prompt: "Inspect the output" }),
			});
			await timers.runNext(runtime);
			assert.equal(runtime.messages.some(({ options }) => options.triggerTurn), false);
			assert.equal(runtime.userMessages.length, 0);
			assert.equal((await runtime.tasks())[0].history[0].wakeDisposition, "pending");

			idle = true;
			await runtime.events.agent_settled({ aborted: false }, runtime.context);
			await timers.runNext(runtime);
			const triggered = runtime.messages.filter(({ options }) => options.triggerTurn);
			assert.equal(triggered.length, 1);
			assert.equal(runtime.userMessages.length, 0, "scheduler wakes are not user input on a patched Pi");
			assert.equal(triggered[0].message.customType, "scheduled-task");
			assert.equal(triggered[0].message.display, true);
			assert.equal(triggered[0].options.deliverAs, "followUp");
			assert.match(triggered[0].message.content, /Inspect the output/);
			if (action === "shell") assert.match(triggered[0].message.content, /test output/);
			assert.equal((await runtime.tasks())[0].history[0].wakeDisposition, "delivered");
		} finally {
			await runtime.close();
		}
	});
}

test("an older Pi holds busy wakes out of the queue and delivers directly when idle", async () => {
	const timers = controlledTimers();
	const runtime = await harness(__dirname + "/..", async () => ({ code: 0, stdout: "legacy output", stderr: "" }), {
		...timers.sandbox,
		AgentSession: class {},
	});
	let idle = false;
	runtime.context.isIdle = () => idle;
	try {
		await runtime.start();
		await runtime.call("schedule_task", { action: "shell", command: "check", schedule: "0.02s", wakeOn: "always" });
		await timers.runNext(runtime);
		assert.equal(runtime.userMessages.length, 0, "must not queue into Pi's follow-up queue while busy");
		assert.equal(runtime.messages.some(({ options }) => options.triggerTurn), false);
		assert.equal((await runtime.tasks())[0].history[0].wakeDisposition, "pending");

		await runtime.events.agent_end({}, runtime.context);
		idle = true;
		await timers.runNext(runtime);
		assert.equal(runtime.userMessages.length, 1);
		assert.equal(runtime.userMessages[0].options, undefined);
		assert.match(runtime.userMessages[0].text, /legacy output/);
		assert.equal(runtime.messages.some(({ options }) => options.triggerTurn), false);
		assert.equal((await runtime.tasks())[0].history[0].wakeDisposition, "delivered");
	} finally {
		await runtime.close();
	}
});
