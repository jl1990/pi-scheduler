"use strict";

// pi.sendMessage returns nothing and Pi keeps a rejected send to itself, so a
// wake counts as delivered only once Pi emits message_start for it.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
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
		await until(() => triggered(runtime).length === 1, "sent once the session has started");
		await runtime.settle();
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

// Expanded messages print their details. The attempt ID is only there for
// message_start, so it must not show up in the conversation.
test("an expanded wake does not show its attempt ID", async () => {
	const theme = { fg: (_color, text) => text, bold: (text) => text };
	const runtime = await harness(ROOT, exec);
	try {
		await runtime.start();
		await runtime.call("schedule_task", { action: "prompt", schedule: "0.02s", prompt: "Check the PR" });
		await runtime.call("schedule_task", { action: "message", schedule: "0.02s", message: "Look at CI", triggerTurn: true });
		await until(() => triggered(runtime).length === 2, "both wakes sent");
		await runtime.settle();
		const render = (text) => {
			const { message } = triggered(runtime).find((sent) => sent.message.content.includes(text));
			assert.ok(message.details.attemptId);
			return { message, text: runtime.messageRenderers["scheduled-task"](message, { expanded: true }, theme).text };
		};
		const prompt = render("Check the PR");
		assert.equal(prompt.text, `scheduled ${prompt.message.content}`);
		const message = render("Look at CI");
		assert.deepEqual(Object.keys(JSON.parse(message.text.slice(message.text.indexOf("\n")))), ["task"]);
		assert.ok(!message.text.includes(message.message.details.attemptId));
	} finally {
		await runtime.close();
	}
});

// A wake that started must not stay "dispatching", which tells the user that it
// probably never reached the agent.
async function startedWake(run) {
	const timers = controlledTimers();
	const errors = [];
	const store = { transact: undefined };
	let refresh;
	const runtime = await harness(ROOT, exec, {
		...timers.sandbox,
		setTimeout: (callback, delay) => (delay === 1000 ? setTimeout : timers.sandbox.setTimeout)(callback, delay),
		clearTimeout: (handle) => { timers.sandbox.clearTimeout(handle); clearTimeout(handle); },
		setInterval: (callback, delay) => {
			if (delay === 5000) refresh = callback;
			return { unref() {} };
		},
		require: storeOverride(store),
	});
	Object.assign(runtime.context, { hasUI: true, ui: { notify: (text, level) => { if (level === "error") errors.push(text); }, setWidget() {} } });
	runtime.startsTurns = false;
	try {
		await runtime.start();
		await runtime.call("schedule_task", { action: "prompt", schedule: "0.02s", prompt: "Check the PR" });
		await timers.runNext(runtime);
		await run({
			runtime, store, errors,
			start: () => runtime.startTurn(triggered(runtime)[0].message),
			refresh: async () => { refresh(); await runtime.settle(); },
			refreshOnly: async () => {
				let done = false;
				refresh().then(() => { done = true; });
				await until(() => done, "the refresh to finish");
			},
		});
	} finally {
		store.transact = undefined;
		await runtime.close();
	}
}

function storeOverride(store) {
	const extensionRequire = createRequire(path.join(ROOT, "extensions/scheduler/index.ts"));
	return (id) => {
		const module = extensionRequire(id);
		if (id !== "./task-store.cjs") return module;
		return {
			...module,
			createTaskStore: (options) => {
				const real = module.createTaskStore(options);
				store.real = real.transact;
				return { ...real, transact: (mutator) => (store.transact ?? real.transact)(mutator) };
			},
		};
	};
}

const failingTransact = async () => { throw new Error("disk full"); };
// A write can also fail after the mutator ran.
const failingWrite = (runtime) => async (mutator) => {
	const { tasks, pendingWakes = [] } = JSON.parse(fs.readFileSync(runtime.stateFile, "utf8"));
	await mutator(tasks, pendingWakes);
	throw new Error("disk full");
};

test("a start that could not be saved is reported once and saved by a later refresh, once", () => startedWake(async ({ runtime, store, errors, start, refresh }) => {
	store.transact = failingTransact;
	start();
	await runtime.settle();
	await refresh();
	await refresh();
	assert.deepEqual(errors, ["Failed to record scheduled wake delivery: disk full"]);
	store.transact = undefined;
	await refresh();
	assert.deepEqual(await dispositions(runtime), { history: ["delivered"], result: "delivered" });
	const { revision } = JSON.parse(fs.readFileSync(runtime.stateFile, "utf8"));
	await refresh();
	assert.equal(JSON.parse(fs.readFileSync(runtime.stateFile, "utf8")).revision, revision);
}));

test("a new failure after a successful save is reported again", () => startedWake(async ({ runtime, store, errors, start, refresh }) => {
	for (let failures = 1; failures <= 2; failures++) {
		store.transact = failingTransact;
		start();
		await runtime.settle();
		assert.equal(errors.length, failures);
		store.transact = undefined;
		await refresh();
	}
}));

test("a wake that starts while another start is being saved is saved too", () => startedWake(async ({ runtime, store, start }) => {
	const [task] = await runtime.tasks();
	const other = { ...task.history[0], attemptId: "other", wakeDisposition: "dispatching" };
	const state = JSON.parse(fs.readFileSync(runtime.stateFile, "utf8"));
	state.tasks[0].history.push(other);
	fs.writeFileSync(runtime.stateFile, JSON.stringify(state));
	const real = store.real;
	store.transact = async (mutator) => {
		store.transact = undefined;
		await null;
		runtime.startTurn({ details: { attemptId: "other" }, customType: "scheduled-task" });
		return real(mutator);
	};
	start();
	await runtime.settle();
	assert.deepEqual((await dispositions(runtime)).history, ["delivered", "delivered"]);
}));

test("a start that could not be saved is saved at shutdown", () => startedWake(async ({ runtime, store, start }) => {
	store.transact = failingTransact;
	start();
	await runtime.settle();
	store.transact = undefined;
	await runtime.events.session_shutdown({}, runtime.context);
	assert.deepEqual(await dispositions(runtime), { history: ["delivered"], result: "delivered" });
}));

test("shutdown waits for a start that is still being saved", () => startedWake(async ({ runtime, start }) => {
	start();
	await runtime.events.session_shutdown({}, runtime.context);
	assert.deepEqual(await dispositions(runtime), { history: ["delivered"], result: "delivered" });
}));

test("a store that stays locked holds up neither the refresh nor the shutdown for long", () => startedWake(async ({ runtime, store, start, refreshOnly }) => {
	let unlock;
	let attempts = 0;
	const locked = new Promise((resolve) => { unlock = resolve; });
	const unlockAnyway = setTimeout(unlock, 3500);
	store.transact = async () => { attempts++; await locked; throw new Error("locked"); };
	try {
		start();
		start();
		await refreshOnly();
		const startedAt = Date.now();
		await runtime.events.session_shutdown({}, runtime.context);
		assert.ok(Date.now() - startedAt < 3000, "shutdown gave up on the store");
		assert.equal(attempts, 1, "callers share one attempt");
	} finally {
		clearTimeout(unlockAnyway);
		unlock();
	}
}));

for (const [name, started, failure] of [
	["already started", true, () => failingTransact],
	["already started and the write failed last", true, failingWrite],
	["starts later", false, () => failingTransact],
]) test(`an interrupted follow-up whose delivery could not be saved is confirmed when it ${name}`, async () => {
	const store = { transact: undefined };
	let refresh;
	const runtime = await harness(ROOT, exec, {
		setInterval: (callback, delay) => {
			if (delay === 5000) refresh = callback;
			return { unref() {} };
		},
		require: storeOverride(store),
	});
	const task = core.createScheduledTask({
		action: "shell", schedule: "1h", scope: "global", cwd: ROOT, command: "exit 3", wakeOn: "failure", failurePrompt: "Handle it",
	});
	core.markScheduledTaskRunning([task], task.id, new Date(), {
		runOwner: { pid: DEAD_PID, sessionFile: runtime.context.sessionManager.getSessionFile(), attemptId: "attempt-1" },
	});
	fs.writeFileSync(runtime.stateFile, JSON.stringify({ version: 1, tasks: [task] }));
	const push = runtime.messages.push.bind(runtime.messages);
	runtime.messages.push = (sent) => {
		store.transact = failure(runtime);
		return push(sent);
	};
	try {
		runtime.startsTurns = started ? "synchronously" : false;
		await runtime.start();
		await until(() => triggered(runtime).length === 1, "sent once the session has started");
		await runtime.settle();
		store.transact = undefined;
		assert.deepEqual(await dispositions(runtime), { history: ["dispatching"], result: "dispatching" });
		if (!started) {
			refresh();
			await runtime.settle();
			assert.deepEqual(await dispositions(runtime), { history: ["dispatching"], result: "dispatching" });
			runtime.startTurn(triggered(runtime)[0].message);
		}
		refresh();
		await runtime.settle();
		assert.deepEqual(await dispositions(runtime), { history: ["delivered"], result: "delivered" });
	} finally {
		await runtime.close();
	}
});
