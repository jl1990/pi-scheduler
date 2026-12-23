"use strict";

// pi.sendMessage returns nothing and Pi keeps a rejected send to itself, so a
// wake counts as delivered only once Pi emits message_start for it.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const core = require("../extensions/scheduler/scheduler-core.cjs");
const { harness, until, controlledTimers } = require("./helpers/runtime-harness.cjs");

const ROOT = path.resolve(__dirname, "..");
const DEAD_PID = 2147483647;
const exec = async () => ({ code: 0, stdout: "checked", stderr: "" });

const ACTIONS = {
	prompt: { prompt: "Check the PR" },
	message: { message: "Check the PR", triggerTurn: true },
	shell: { command: "check", wakeOn: "always", followUpPrompt: "Check the PR" },
};

const triggered = (runtime) => runtime.messages.filter(({ options }) => options?.triggerTurn);

async function dispositions(runtime) {
	const [task] = await runtime.tasks();
	return { history: task.history.map((entry) => entry.wakeDisposition), result: task.result.wakeDisposition };
}

for (const [action, payload] of Object.entries(ACTIONS)) {
	for (const held of [false, true]) {
		const name = `${held ? "held" : "idle"} ${action} wake`;

		test(`${name} stays dispatching until Pi starts its turn`, async () => {
			const timers = controlledTimers();
			const runtime = await harness(ROOT, exec, timers.sandbox);
			runtime.startsTurns = false;
			runtime.context.isIdle = () => !held;
			try {
				await runtime.start();
				await runtime.call("schedule_task", { action, schedule: "0.02s", ...payload });
				await timers.runNext(runtime);
				if (held) {
					assert.deepEqual(await dispositions(runtime), { history: ["pending"], result: "pending" });
					runtime.context.isIdle = () => true;
					await runtime.events.agent_settled({ aborted: false }, runtime.context);
					await timers.runNext(runtime);
				}
				assert.equal(triggered(runtime).length, 1);
				assert.deepEqual(await dispositions(runtime), { history: ["dispatching"], result: "dispatching" });
				assert.deepEqual(JSON.parse(fs.readFileSync(runtime.stateFile, "utf8")).pendingWakes, [], "an unconfirmed wake is not queued again");

				runtime.startTurn(triggered(runtime)[0].message);
				await runtime.settle();
				assert.deepEqual(await dispositions(runtime), { history: ["delivered"], result: "delivered" });
			} finally {
				await runtime.close();
			}
		});

		test(`${name} is delivered when Pi starts its turn before the run is saved`, async () => {
			const timers = controlledTimers();
			const runtime = await harness(ROOT, exec, timers.sandbox);
			runtime.startsTurns = "synchronously";
			runtime.context.isIdle = () => !held;
			try {
				await runtime.start();
				await runtime.call("schedule_task", { action, schedule: "0.02s", ...payload });
				await timers.runNext(runtime);
				if (held) {
					runtime.context.isIdle = () => true;
					await runtime.events.agent_settled({ aborted: false }, runtime.context);
					await timers.runNext(runtime);
				}
				assert.deepEqual(await dispositions(runtime), { history: ["delivered"], result: "delivered" });
			} finally {
				await runtime.close();
			}
		});
	}
}

test("a rejected occurrence stays unconfirmed when the next one is delivered", async () => {
	const runtime = await harness(ROOT, exec);
	runtime.startsTurns = false;
	try {
		await runtime.start();
		await runtime.call("schedule_task", { action: "prompt", type: "interval", schedule: "0.1s", prompt: "Check the PR", maxRuns: 2 });
		await until(async () => (await runtime.tasks())[0].history?.length === 1, "first occurrence recorded");
		runtime.startsTurns = true;
		await until(async () => (await runtime.tasks())[0].history.length === 2, "second occurrence recorded");
		await runtime.settle();
		assert.deepEqual(await dispositions(runtime), { history: ["dispatching", "delivered"], result: "delivered" });
	} finally {
		await runtime.close();
	}
});

test("a late start confirms only its own occurrence", async () => {
	const runtime = await harness(ROOT, exec);
	runtime.startsTurns = false;
	try {
		await runtime.start();
		await runtime.call("schedule_task", { action: "prompt", type: "interval", schedule: "0.05s", prompt: "Check the PR", maxRuns: 2 });
		// A task without any run must not get in the way of the lookup.
		await runtime.call("schedule_task", { action: "prompt", schedule: "1h", prompt: "Not run yet" });
		await until(async () => (await runtime.tasks())[0].history?.length === 2, "both occurrences recorded");
		await runtime.settle();
		runtime.startTurn(triggered(runtime)[0].message);
		await runtime.settle();
		assert.deepEqual(await dispositions(runtime), { history: ["delivered", "dispatching"], result: "dispatching" });
	} finally {
		await runtime.close();
	}
});

test("an interrupted follow-up is delivered only once Pi starts its turn", async () => {
	const runtime = await harness(ROOT, exec);
	runtime.startsTurns = false;
	const task = core.createScheduledTask({
		action: "shell", type: "once", schedule: "1h", scope: "global", cwd: ROOT,
		command: "exit 3", wakeOn: "failure", failurePrompt: "Handle the lost watch",
	});
	core.markScheduledTaskRunning([task], task.id, new Date(), {
		runOwner: { pid: DEAD_PID, sessionFile: runtime.context.sessionManager.getSessionFile(), attemptId: task.id },
	});
	fs.writeFileSync(runtime.stateFile, JSON.stringify({ version: 1, tasks: [task] }));
	try {
		await runtime.start();
		await runtime.settle();
		assert.equal(triggered(runtime).length, 1);
		assert.deepEqual(await dispositions(runtime), { history: ["dispatching"], result: "dispatching" });

		runtime.startTurn(triggered(runtime)[0].message);
		await runtime.settle();
		assert.deepEqual(await dispositions(runtime), { history: ["delivered"], result: "delivered" });
	} finally {
		await runtime.close();
	}
});

test("messages that are not scheduled wakes never touch the state", async () => {
	const timers = controlledTimers();
	const runtime = await harness(ROOT, exec, timers.sandbox);
	runtime.startsTurns = false;
	try {
		await runtime.start();
		await runtime.call("schedule_task", { action: "prompt", schedule: "0.02s", prompt: "Check the PR" });
		await timers.runNext(runtime);
		const { attemptId } = (await runtime.tasks())[0].history[0];
		const before = fs.readFileSync(runtime.stateFile, "utf8");
		for (const message of [
			{ role: "user", content: "hello" },
			{ role: "custom", customType: "another-extension", details: { attemptId } },
			{ role: "custom", customType: "scheduled-task", details: { task: {} } },
			{ role: "custom", customType: "scheduled-task" },
		]) runtime.events.message_start({ type: "message_start", message }, runtime.context);
		await runtime.settle();
		assert.equal(fs.readFileSync(runtime.stateFile, "utf8"), before);
	} finally {
		await runtime.close();
	}
});

test("a start for a task removed meanwhile is ignored", async () => {
	const timers = controlledTimers();
	const runtime = await harness(ROOT, exec, timers.sandbox);
	runtime.startsTurns = false;
	try {
		await runtime.start();
		await runtime.call("schedule_task", { action: "prompt", schedule: "0.02s", prompt: "Check the PR" });
		await timers.runNext(runtime);
		await runtime.call("manage_scheduled_task", { action: "remove", id: (await runtime.tasks())[0].id });
		runtime.startTurn(triggered(runtime)[0].message);
		await runtime.settle();
		assert.deepEqual(await runtime.tasks(), []);
	} finally {
		await runtime.close();
	}
});
