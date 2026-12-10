const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const core = require("../extensions/scheduler/scheduler-core.cjs");
const { harness, until } = require("./helpers/runtime-harness.cjs");

const ROOT = path.resolve(__dirname, "..");
const STATE_REFRESH_INTERVAL_MS = 5_000;
const triggeredTurns = (runtime) => runtime.messages.filter(({ options }) => options?.triggerTurn);

// Captures the 5-second state refresh so a test can run it on demand.
function refreshCapture() {
	const captured = { refresh: undefined };
	captured.sandbox = {
		setInterval: (callback, delay) => {
			if (delay === STATE_REFRESH_INTERVAL_MS) captured.refresh = callback;
			return { unref() {} };
		},
		clearInterval() {},
	};
	captured.run = async (runtime) => {
		await captured.refresh();
		await runtime.settle();
	};
	return captured;
}

async function holdShellWake(runtime, name) {
	await runtime.call("schedule_task", { action: "shell", schedule: "0.02s", command: name, name, wakeOn: "always", followUpPrompt: name });
	await until(async () => (await runtime.tasks()).find((task) => task.name === name)?.history?.length === 1, `${name} held`);
	await runtime.settle();
}

const disposition = async (runtime, name) => (await runtime.tasks()).find((task) => task.name === name).history[0].wakeDisposition;

test("the state refresh delivers a held wake when Pi went idle without a settle event", async () => {
	const capture = refreshCapture();
	const runtime = await harness(ROOT, async () => ({ code: 0, stdout: "ok", stderr: "" }), capture.sandbox);
	let idle = false;
	runtime.context.isIdle = () => idle;
	try {
		await runtime.start();
		await holdShellWake(runtime, "first");

		// Pi builds that never emit agent_settled (or a turn that failed to start).
		idle = true;
		await capture.run(runtime);
		await until(async () => (await disposition(runtime, "first")) === "delivered", "first delivered by the refresh");

		// Right after a dispatch, the refresh waits for that turn instead of stacking another wake.
		idle = false;
		await holdShellWake(runtime, "second");
		idle = true;
		await capture.run(runtime);
		assert.equal(await disposition(runtime, "second"), "pending");
		assert.equal(triggeredTurns(runtime).length, 1);

		// Once the dispatched turn starts, the refresh may deliver the next held wake.
		await runtime.events.agent_start({}, runtime.context);
		await capture.run(runtime);
		await until(async () => (await disposition(runtime, "second")) === "delivered", "second delivered after agent_start");
		assert.equal(triggeredTurns(runtime).length, 2);
	} finally {
		await runtime.close();
	}
});

test("settle events after the session shut down do not deliver held wakes", async () => {
	const runtime = await harness(ROOT, async () => ({ code: 0, stdout: "ok", stderr: "" }));
	let idle = false;
	runtime.context.isIdle = () => idle;
	try {
		await runtime.start();
		await holdShellWake(runtime, "late");
		await runtime.events.session_shutdown({}, runtime.context);
		idle = true;
		await runtime.events.agent_settled({ aborted: false }, runtime.context);
		await new Promise((resolve) => setTimeout(resolve, 30));
		await runtime.settle();
		assert.equal(triggeredTurns(runtime).length, 0);
		assert.equal(await disposition(runtime, "late"), "session-suppressed");
	} finally {
		await runtime.close();
	}
});

test("an in-memory Pi session (no session file) has no interrupted notices to deliver", async () => {
	const capture = refreshCapture();
	const runtime = await harness(ROOT, async () => ({ code: 0 }), capture.sandbox);
	try {
		await runtime.start();
		runtime.context.sessionManager = { getSessionFile: () => undefined };
		await capture.run(runtime);
		assert.deepEqual(runtime.messages, []);
	} finally {
		await runtime.close();
	}
});

test("listing tasks picks up and arms a task another Pi process added", async () => {
	const runtime = await harness(ROOT, async () => ({ code: 0 }));
	try {
		await runtime.start();
		await runtime.call("schedule_task", { action: "message", scope: "cwd", schedule: "1h", message: "mine", triggerTurn: false });
		const state = JSON.parse(await fs.readFile(runtime.stateFile, "utf8"));
		const external = core.createScheduledTask({
			action: "message", scope: "cwd", cwd: ROOT, schedule: "0.05s", message: "from another process", triggerTurn: false,
		}, new Date());
		state.tasks.push(external);
		state.revision += 1;
		await fs.writeFile(runtime.stateFile, JSON.stringify(state));

		const listed = await runtime.call("list_scheduled_tasks", {});
		assert.ok(listed.details.tasks.some((task) => task.id === external.id), "the listing shows the external task");
		await until(() => runtime.messages.some(({ message }) => message.content === "⏰ from another process"), "external task armed and fired");
	} finally {
		await runtime.close();
	}
});

test("a running task whose recorded owner pid is invalid is recovered on start", async () => {
	const runtime = await harness(ROOT, async () => ({ code: 0 }));
	try {
		const now = new Date();
		const task = core.createScheduledTask({ action: "message", type: "once", schedule: "1h", scope: "cwd", cwd: ROOT, message: "x" }, now);
		core.markScheduledTaskRunning([task], task.id, now, { runOwner: { pid: 0, attemptId: task.id } });
		await fs.writeFile(runtime.stateFile, JSON.stringify({ version: 1, tasks: [task] }));
		await runtime.start();
		const [recovered] = await runtime.tasks();
		assert.notEqual(recovered.status, "running", "pid 0 is never a live owner");
	} finally {
		await runtime.close();
	}
});

test("without PI_SCHEDULER_STATE_FILE, state lives under ~/.pi/agent/state/scheduler", async () => {
	const env = { ...process.env };
	delete env.PI_SCHEDULER_STATE_FILE;
	const runtime = await harness(ROOT, async () => ({ code: 0 }), { process: { ...process, env } });
	try {
		await runtime.start();
		await runtime.call("schedule_task", { action: "message", scope: "cwd", schedule: "1h", message: "home", triggerTurn: false });
		// The harness points homedir() at its temporary directory.
		const home = path.dirname(runtime.stateFile);
		const saved = JSON.parse(await fs.readFile(path.join(home, ".pi", "agent", "state", "scheduler", "tasks.json"), "utf8"));
		assert.equal(saved.tasks[0].message, "home");
	} finally {
		await runtime.close();
	}
});
