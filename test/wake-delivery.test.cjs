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
			assert.equal(runtime.userMessages.length, 0, "scheduler wakes are never user input");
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
			assert.equal(runtime.userMessages.length, 0, "scheduler wakes are never user input");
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

test("wakes reach the agent as custom messages, never as user input that abort or Alt+Up could move into the editor", async () => {
	// Released Pi (1.6.1 through 1.9.0) has no AgentSession.dequeueUserMessages.
	// The scheduler must not depend on it.
	const timers = controlledTimers();
	const runtime = await harness(__dirname + "/..", async () => ({ code: 0, stdout: "stock pi output", stderr: "" }), timers.sandbox);
	let idle = false;
	runtime.context.isIdle = () => idle;
	try {
		await runtime.start();
		await runtime.call("schedule_task", { action: "shell", command: "check", schedule: "0.02s", wakeOn: "always" });
		await timers.runNext(runtime);
		assert.equal(runtime.messages.some(({ options }) => options.triggerTurn), false, "nothing is sent while busy");
		assert.equal((await runtime.tasks())[0].history[0].wakeDisposition, "pending");

		await runtime.events.agent_end({}, runtime.context);
		idle = true;
		await timers.runNext(runtime);
		const triggered = runtime.messages.filter(({ options }) => options.triggerTurn);
		assert.equal(triggered.length, 1);
		assert.equal(triggered[0].message.customType, "scheduled-task");
		assert.match(triggered[0].message.content, /stock pi output/);
		assert.equal(runtime.userMessages.length, 0);
		assert.equal((await runtime.tasks())[0].history[0].wakeDisposition, "delivered");
	} finally {
		await runtime.close();
	}
});
