const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { harness, until } = require("./helpers/runtime-harness.cjs");
const core = require("../extensions/scheduler/scheduler-core.cjs");

const ROOT = __dirname + "/..";
const DEAD_PID = 2147483647;
const triggeredTurns = (runtime) => runtime.messages.filter(({ options }) => options?.triggerTurn);

for (const action of ["shell", "prompt", "message"]) {
	test(`holds ${action} wake while busy and delivers on agent_settled`, async () => {
		const runtime = await harness(ROOT, async () => ({ code: 0, stdout: "check ok", stderr: "" }));
		let idle = false;
		runtime.context.isIdle = () => idle;
		try {
			await runtime.start();
			const created = await runtime.call("schedule_task", {
				action,
				schedule: "0.02s",
				...(action === "shell"
					? { command: "check", wakeOn: "always", followUpPrompt: "Inspect the output" }
					: action === "prompt"
						? { prompt: "Inspect the output" }
						: { message: "Inspect the output", triggerTurn: true }),
			});
			const id = created.details.task.id;

			await until(async () => (await runtime.tasks()).find((t) => t.id === id)?.history?.length === 1, "attempt recorded");
			await runtime.settle();

			// While busy, nothing is handed to Pi's follow-up/steer queues.
			assert.equal(runtime.wakes.length, 0, "must not queue wake into Pi while busy");
			assert.equal(runtime.userMessages.length, 0, "must not queue user message into Pi while busy");
			assert.equal(
				runtime.messages.some(({ options }) => options?.triggerTurn),
				false,
				"must not trigger a turn while busy",
			);

			let [task] = await runtime.tasks();
			assert.equal(task.history[0].wakeDisposition, "pending");
			assert.equal(task.result.wakeDisposition, "pending");

			// Turn ends and session becomes idle.
			idle = true;
			await runtime.events.agent_settled({ aborted: false }, runtime.context);
			await until(async () => (await runtime.tasks()).find((t) => t.id === id)?.history?.[0]?.wakeDisposition === "delivered", "held wake delivered");

			[task] = await runtime.tasks();
			assert.equal(task.history[0].wakeDisposition, "delivered");
			assert.equal(task.result.wakeDisposition, "delivered");
			if (action === "message") {
				const triggered = runtime.messages.filter(({ options }) => options?.triggerTurn);
				assert.equal(triggered.length, 1);
				assert.match(triggered[0].message.content, /Inspect the output/);
			} else {
				assert.equal(runtime.wakes.length, 1);
				assert.match(runtime.wakes[0].text, /Inspect the output/);
			}
		} finally {
			await runtime.close();
		}
	});
}

test("aborted turn that retries immediately keeps the wake held until the retry settles", async () => {
	const runtime = await harness(ROOT, async () => ({ code: 0, stdout: "ready", stderr: "" }));
	let idle = false;
	runtime.context.isIdle = () => idle;
	try {
		await runtime.start();
		const created = await runtime.call("schedule_task", {
			action: "shell",
			schedule: "0.02s",
			command: "check",
			wakeOn: "always",
			followUpPrompt: "Act on the check",
		});
		const id = created.details.task.id;
		await until(async () => (await runtime.tasks()).find((t) => t.id === id)?.history?.length === 1, "attempt recorded");
		await runtime.settle();

		// Turn aborts and another extension retries right after agent_settled (before the macrotask drain runs).
		idle = true;
		await runtime.events.agent_end({}, runtime.context);
		await runtime.events.agent_settled({ aborted: true }, runtime.context);
		// Retry starts immediately, flipping session back to busy before the next timer tick.
		idle = false;
		await new Promise((resolve) => setTimeout(resolve, 30));
		await runtime.settle();

		assert.equal(triggeredTurns(runtime).length, 0, "wake must stay held while retry is running");
		assert.equal((await runtime.tasks())[0].history[0].wakeDisposition, "pending");

		// Now the retry finishes and the session truly becomes idle.
		idle = true;
		await runtime.events.agent_settled({ aborted: false }, runtime.context);
		await until(async () => (await runtime.tasks())[0].history[0].wakeDisposition === "delivered", "wake delivered after retry");

		assert.equal(triggeredTurns(runtime).length, 1);
		assert.match(triggeredTurns(runtime)[0].message.content, /Act on the check/);
	} finally {
		await runtime.close();
	}
});

test("older Pi that only emits agent_end still delivers held wakes once idle", async () => {
	const runtime = await harness(ROOT, async () => ({ code: 0, stdout: "legacy ok", stderr: "" }));
	let idle = false;
	runtime.context.isIdle = () => idle;
	try {
		await runtime.start();
		await runtime.call("schedule_task", {
			action: "shell",
			schedule: "0.02s",
			command: "check",
			wakeOn: "always",
			followUpPrompt: "Check legacy result",
		});
		await until(async () => (await runtime.tasks())[0]?.history?.length === 1, "attempt recorded");
		await runtime.settle();

		assert.equal(triggeredTurns(runtime).length, 0);
		assert.equal((await runtime.tasks())[0].history[0].wakeDisposition, "pending");

		// During agent_end Pi is not yet idle; it becomes idle right after agent_end unwinds.
		await runtime.events.agent_end({}, runtime.context);
		idle = true;
		await until(async () => (await runtime.tasks())[0].history[0].wakeDisposition === "delivered", "delivered after agent_end");

		assert.equal(triggeredTurns(runtime).length, 1);
		assert.match(triggeredTurns(runtime)[0].message.content, /legacy ok/);
	} finally {
		await runtime.close();
	}
});

test("multiple held wakes drain in FIFO order, one per settled turn", async () => {
	const runtime = await harness(ROOT, async () => ({ code: 0, stdout: "ok", stderr: "" }));
	let idle = false;
	runtime.context.isIdle = () => idle;
	try {
		await runtime.start();
		await runtime.call("schedule_task", { action: "prompt", schedule: "0.02s", prompt: "first wake" });
		// Tasks due almost together can be claimed in any order.
		await until(async () => (await runtime.tasks())[0].history?.length === 1, "first attempt recorded");
		await runtime.call("schedule_task", { action: "prompt", schedule: "0.02s", prompt: "second wake" });

		await until(async () => (await runtime.tasks()).every((t) => t.history?.length === 1), "both attempts recorded");
		await runtime.settle();
		assert.equal(runtime.wakes.length, 0);

		// First turn finishes -> only the first wake is delivered.
		idle = true;
		await runtime.events.agent_settled({ aborted: false }, runtime.context);
		await until(() => runtime.wakes.length === 1, "first wake delivered");
		await runtime.settle();
		assert.equal(runtime.wakes.length, 1, "second wake must remain held for the next turn");
		assert.match(runtime.wakes[0].text, /first wake/);

		// Second turn finishes -> second wake is delivered.
		await runtime.events.agent_settled({ aborted: false }, runtime.context);
		await until(() => runtime.wakes.length === 2, "second wake delivered");
		await runtime.settle();
		assert.match(runtime.wakes[1].text, /second wake/);

		const tasks = await runtime.tasks();
		assert.ok(tasks.every((t) => t.history[0].wakeDisposition === "delivered"));
	} finally {
		await runtime.close();
	}
});

test("held wake waits for manual compaction to finish", async () => {
	const runtime = await harness(ROOT, async () => ({ code: 0, stdout: "ok", stderr: "" }));
	let idle = false;
	runtime.context.isIdle = () => idle;
	try {
		await runtime.start();
		await runtime.call("schedule_task", { action: "prompt", schedule: "0.02s", prompt: "after compact" });
		await until(async () => (await runtime.tasks())[0]?.history?.length === 1, "attempt recorded");
		await runtime.settle();
		assert.equal(runtime.wakes.length, 0);

		idle = true;
		await runtime.events.session_compact({ willRetry: false }, runtime.context);
		await until(() => runtime.wakes.length === 1, "delivered after session_compact");
		assert.match(runtime.wakes[0].text, /after compact/);
	} finally {
		await runtime.close();
	}
});

test("session_shutdown drops held wakes and marks their history session-suppressed", async () => {
	const runtime = await harness(ROOT, async () => ({ code: 0, stdout: "ok", stderr: "" }));
	runtime.context.isIdle = () => false;
	try {
		await runtime.start();
		await runtime.call("schedule_task", {
			action: "shell",
			schedule: "0.02s",
			command: "check",
			wakeOn: "always",
			followUpPrompt: "Should not deliver after shutdown",
		});
		await until(async () => (await runtime.tasks())[0]?.history?.length === 1, "attempt recorded");
		await runtime.settle();
		assert.equal((await runtime.tasks())[0].history[0].wakeDisposition, "pending");

		await runtime.events.session_shutdown({}, runtime.context);
		await runtime.settle();

		const [task] = await runtime.tasks();
		assert.equal(runtime.wakes.length, 0);
		assert.equal(task.history[0].wakeDisposition, "session-suppressed");
		assert.equal(task.result.wakeDisposition, "session-suppressed");
	} finally {
		await runtime.close();
	}
});

test("failed held wake delivery records failed and continues to the next held wake", async () => {
	const runtime = await harness(ROOT, async () => ({ code: 0, stdout: "ok", stderr: "" }));
	let idle = false;
	runtime.context.isIdle = () => idle;
	const origPush = runtime.wakes.push.bind(runtime.wakes);
	let attempts = 0;
	runtime.wakes.push = (...args) => {
		attempts += 1;
		if (attempts === 1) throw new Error("delivery boom");
		return origPush(...args);
	};
	try {
		await runtime.start();
		await runtime.call("schedule_task", { action: "prompt", schedule: "0.02s", prompt: "first fails" });
		// Queue the first wake before arming the second, even on a busy runner.
		await until(async () => (await runtime.tasks())[0]?.history?.length === 1, "first recorded");
		await runtime.settle();
		await runtime.call("schedule_task", { action: "prompt", schedule: "0.04s", prompt: "second succeeds" });
		await until(async () => (await runtime.tasks()).every((t) => t.history?.length === 1), "both recorded");
		await runtime.settle();

		idle = true;
		await runtime.events.agent_settled({ aborted: false }, runtime.context);
		await until(() => runtime.wakes.length === 1, "second wake delivered after first failed");
		await runtime.settle();

		const tasks = await runtime.tasks();
		const first = tasks.find((t) => t.prompt === "first fails");
		const second = tasks.find((t) => t.prompt === "second succeeds");
		assert.equal(first.history[0].wakeDisposition, "failed");
		assert.match(first.history[0].wakeError, /delivery boom/);
		assert.equal(second.history[0].wakeDisposition, "delivered");
		assert.match(runtime.wakes[0].text, /second succeeds/);
	} finally {
		await runtime.close();
	}
});

test("interrupted one-shot shell wake stays pending on disk while busy and delivers once idle", async () => {
	const runtime = await harness(ROOT, async () => ({ code: 0, stdout: "", stderr: "" }));
	let idle = false;
	runtime.context.isIdle = () => idle;
	const sessionFile = runtime.context.sessionManager.getSessionFile();
	const task = core.createScheduledTask({
		action: "shell",
		type: "once",
		schedule: "1h",
		scope: "global",
		cwd: ROOT,
		command: "exit 3",
		wakeOn: "failure",
		failurePrompt: "Handle the interrupted command",
	});
	core.markScheduledTaskRunning([task], task.id, new Date(), {
		runOwner: { pid: DEAD_PID, sessionFile, attemptId: task.id },
	});
	fs.writeFileSync(runtime.stateFile, JSON.stringify({ version: 1, tasks: [task] }));

	try {
		await runtime.start();
		await runtime.settle();

		assert.equal(runtime.wakes.length, 0, "interrupted wake must not enter Pi queue while busy");
		assert.equal((await runtime.tasks())[0].history[0].wakeDisposition, "pending");

		idle = true;
		await runtime.events.agent_settled({ aborted: false }, runtime.context);
		await until(() => runtime.wakes.length === 1, "interrupted wake delivered when idle");
		await runtime.settle();

		assert.match(runtime.wakes[0].text, /Handle the interrupted command/);
		assert.equal((await runtime.tasks())[0].history[0].wakeDisposition, "delivered");
	} finally {
		await runtime.close();
	}
});

test("session_start replacing an active session suppresses held wakes from the previous generation", async () => {
	const runtime = await harness(ROOT, async () => ({ code: 0, stdout: "ok", stderr: "" }));
	runtime.context.isIdle = () => false;
	try {
		await runtime.start();
		await runtime.call("schedule_task", { action: "prompt", schedule: "0.02s", prompt: "old session wake" });
		await until(async () => (await runtime.tasks())[0]?.history?.length === 1, "attempt recorded");
		await runtime.settle();
		assert.equal((await runtime.tasks())[0].history[0].wakeDisposition, "pending");

		const replacement = { ...runtime.context, isIdle: () => true };
		await runtime.events.session_start({}, replacement);
		await runtime.events.agent_settled({ aborted: false }, replacement);
		await new Promise((resolve) => setTimeout(resolve, 30));
		await runtime.settle();

		assert.equal(runtime.wakes.length, 0);
		assert.equal((await runtime.tasks())[0].history[0].wakeDisposition, "session-suppressed");
	} finally {
		await runtime.close();
	}
});

test("wake arriving while a held wake is queued to drain stays behind it in FIFO order", async () => {
	const runtime = await harness(ROOT, async () => ({ code: 0, stdout: "ok", stderr: "" }));
	let idle = false;
	runtime.context.isIdle = () => idle;
	try {
		await runtime.start();
		await runtime.call("schedule_task", { action: "prompt", schedule: "0.02s", prompt: "held first" });
		await until(async () => (await runtime.tasks())[0]?.history?.length === 1, "first recorded");
		await runtime.settle();

		// Turn settles -> drain timer is armed for "held first", then a second task fires while idle.
		idle = true;
		await runtime.events.agent_settled({ aborted: false }, runtime.context);
		await runtime.call("schedule_task", { action: "prompt", schedule: "0.01s", prompt: "arrived second" });

		// Under load the second task can fire after the drain and go out directly,
		// so both may land before this polls; the order is what this test checks.
		await until(() => runtime.wakes.length >= 1, "first wake delivered");
		await runtime.settle();
		assert.match(runtime.wakes[0].text, /held first/);

		await until(async () => (await runtime.tasks()).length === 2
			&& (await runtime.tasks()).every((t) => t.history?.length === 1), "second recorded");
		if (runtime.wakes.length < 2) {
			await runtime.events.agent_settled({ aborted: false }, runtime.context);
			await until(() => runtime.wakes.length === 2, "second wake delivered");
		}
		assert.match(runtime.wakes[1].text, /arrived second/);
	} finally {
		await runtime.close();
	}
});

test("passive notify and non-waking message still deliver immediately while busy", async () => {
	const runtime = await harness(ROOT, async () => ({ code: 0, stdout: "ok", stderr: "" }));
	runtime.context.isIdle = () => false;
	try {
		await runtime.start();
		await runtime.call("schedule_task", { action: "notify", schedule: "0.02s", message: "Heads up" });
		await runtime.call("schedule_task", { action: "message", schedule: "0.03s", message: "FYI only", triggerTurn: false });

		await until(async () => (await runtime.tasks()).every((t) => t.history?.length === 1), "both delivered");
		await runtime.settle();

		assert.equal(runtime.wakes.length, 0);
		assert.equal(runtime.messages.filter(({ options }) => options?.triggerTurn).length, 0);
		assert.ok(runtime.messages.some(({ message }) => message.content.includes("Heads up")));
		assert.ok(runtime.messages.some(({ message }) => message.content.includes("FYI only")));
		assert.ok((await runtime.tasks()).every((t) => t.history[0].wakeDisposition === "not-requested"));
	} finally {
		await runtime.close();
	}
});
