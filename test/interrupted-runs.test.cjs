const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const core = require("../extensions/scheduler/scheduler-core.cjs");
const { harness } = require("./helpers/runtime-harness.cjs");

const ROOT = `${__dirname}/..`;
const NOW = new Date("2026-07-05T12:00:00Z");
const DEAD_PID = 2_147_483_646;
const OWNER = "/sessions/owner.jsonl";

function interruptedTask(input, id) {
	const tasks = [core.createScheduledTask({ type: "once", schedule: "5m", ...input }, NOW, () => id)];
	core.markScheduledTaskRunning(tasks, id, NOW, { runOwner: { pid: DEAD_PID, attemptId: `${id}-attempt`, sessionFile: OWNER } });
	core.recoverInterruptedTasks(tasks, new Date(NOW.getTime() + 1000), { isOwnerActive: () => false });
	return tasks[0];
}

test("recovery records the owning session and leaves a lost one-shot run pending for it", () => {
	const once = interruptedTask({ action: "shell", command: "check", failurePrompt: "investigate" }, "once");
	assert.equal(once.status, "failed");
	assert.equal(once.history[0].sessionFile, OWNER);
	assert.equal(once.history[0].wakeDisposition, "pending");
	assert.equal(core.pendingInterruptedRun(once, OWNER), once.history[0]);
	assert.equal(core.pendingInterruptedRun(once, "/sessions/other.jsonl"), undefined);

	const recurring = interruptedTask({ action: "shell", type: "interval", command: "check", failurePrompt: "investigate" }, "recurring");
	assert.equal(recurring.status, "pending");
	assert.equal(recurring.history[0].sessionFile, OWNER);
	assert.equal(recurring.history[0].wakeDisposition, "not-requested", "a rescheduled task runs again instead");
	assert.equal(core.pendingInterruptedRun(recurring, OWNER), undefined);

	const unowned = [core.createScheduledTask({ action: "shell", type: "once", schedule: "5m", command: "check" }, NOW, () => "unowned")];
	core.markScheduledTaskRunning(unowned, "unowned", NOW, { runOwner: { pid: DEAD_PID, attemptId: "unowned-attempt" } });
	core.recoverInterruptedTasks(unowned, NOW, { isOwnerActive: () => false });
	assert.equal(unowned[0].history[0].wakeDisposition, "not-requested");

	const [saved] = core.sanitizeTasks([once], NOW);
	assert.equal(saved.history[0].sessionFile, OWNER);
});

test("an interrupted run wakes the agent only when the task could have woken it", () => {
	const notice = (input) => core.interruptedRunNotice(core.createScheduledTask({ type: "once", schedule: "5m", ...input }, NOW));
	assert.deepEqual(notice({ action: "shell", command: "check", failurePrompt: "fix it", followUpPrompt: "look" }), { wake: true, instruction: "fix it" });
	assert.deepEqual(notice({ action: "shell", command: "check", successPrompt: "ship it" }), { wake: true, instruction: undefined });
	assert.deepEqual(notice({ action: "shell", command: "check", wakeOn: "success" }), { wake: true, instruction: undefined });
	assert.deepEqual(notice({ action: "shell", command: "check" }), { wake: false, instruction: undefined });
	assert.deepEqual(notice({ action: "prompt", prompt: "check CI" }), { wake: true });
	assert.deepEqual(notice({ action: "message", message: "hi", triggerTurn: false }), { wake: false });
	assert.deepEqual(notice({ action: "notify", message: "hi" }), { wake: false });
});

// Leave a one-shot task running under a Pi process that no longer exists.
async function interruptRun(h, update) {
	const state = JSON.parse(await fs.readFile(h.stateFile, "utf8"));
	const [task] = state.tasks;
	const startedAt = new Date().toISOString();
	Object.assign(task, { status: "running", lastStatus: "running", startedAt, runAttemptId: "lost-attempt" });
	task.runOwner = { pid: DEAD_PID, attemptId: "lost-attempt", sessionFile: h.context.sessionManager.getSessionFile(), startedAt };
	update?.(task);
	state.revision += 1;
	await fs.writeFile(h.stateFile, JSON.stringify(state));
}

async function restartWithInterruptedTask(h, taskInput, update) {
	await h.start();
	await h.call("schedule_task", { type: "once", schedule: "1h", ...taskInput });
	await h.events.session_shutdown({}, h.context);
	await h.settle();
	await interruptRun(h, update);
	await h.start();
	await h.settle();
}

test("the owning session is woken once when its interrupted one-shot task is recovered", async () => {
	let executions = 0;
	const h = await harness(ROOT, async () => { executions++; return { code: 0, stdout: "", stderr: "" }; });
	try {
		await restartWithInterruptedTask(h, { action: "shell", command: "gh run watch 42", failurePrompt: "Re-arm the CI watch" });
		assert.equal(h.wakes.length, 1);
		assert.match(h.wakes[0].text, /^\[Scheduled task \S+ interrupted\]/);
		assert.match(h.wakes[0].text, /was not re-run/);
		assert.match(h.wakes[0].text, /Command: gh run watch 42/);
		assert.match(h.wakes[0].text, /Follow-up instruction:\nRe-arm the CI watch$/);
		assert.equal(h.wakes[0].options.deliverAs, "followUp");
		const [task] = await h.tasks();
		assert.equal(task.status, "failed");
		assert.equal(task.history[0].outcome.status, "interrupted");
		assert.equal(task.history[0].wakeDisposition, "delivered");
		assert.equal(executions, 0, "the interrupted command is never re-run");

		await h.events.session_shutdown({}, h.context);
		await h.start();
		await h.settle();
		assert.equal(h.wakes.length, 1, "a later start does not repeat the wake");
	} finally {
		await h.close();
	}
});

test("a shared-scope task wakes only the session that ran it", async () => {
	const h = await harness(ROOT, async () => ({ code: 0, stdout: "", stderr: "" }));
	try {
		await restartWithInterruptedTask(h, { action: "shell", scope: "cwd", command: "check", followUpPrompt: "review" }, (task) => {
			task.runOwner.sessionFile = "/sessions/other.jsonl";
		});
		assert.equal(h.wakes.length, 0);
		const [task] = await h.tasks();
		assert.equal(task.history[0].sessionFile, "/sessions/other.jsonl");
		assert.equal(task.history[0].wakeDisposition, "pending");
	} finally {
		await h.close();
	}
});

test("an interrupted task that never wakes the agent is recorded without a turn", async () => {
	const h = await harness(ROOT, async () => ({ code: 0, stdout: "", stderr: "" }));
	try {
		await restartWithInterruptedTask(h, { action: "shell", command: "check" });
		assert.equal(h.wakes.length, 0);
		const notice = h.messages.find(({ message }) => /interrupted\]/.test(message.content));
		assert.ok(notice, "the interruption is recorded in the session");
		assert.notEqual(notice.options.triggerTurn, true);
		assert.equal((await h.tasks())[0].history[0].wakeDisposition, "suppressed");
	} finally {
		await h.close();
	}
});

test("a run recovered by a later state refresh still wakes the restarted session", async () => {
	let refresh;
	const h = await harness(ROOT, async () => ({ code: 0, stdout: "", stderr: "" }), {
		setInterval: (callback, delay) => { if (delay === 5000) refresh = callback; return { unref() {} }; },
		clearInterval: () => {},
	});
	try {
		await h.start();
		await h.call("schedule_task", { type: "once", schedule: "1h", action: "shell", command: "check", failurePrompt: "re-arm" });
		// The old Pi process exits only after the restarted session has started.
		await interruptRun(h);
		assert.equal(h.wakes.length, 0);
		await refresh();
		await h.settle();
		assert.equal(h.wakes.length, 1);
		assert.match(h.wakes[0].text, /re-arm$/);
		assert.equal((await h.tasks())[0].history[0].wakeDisposition, "delivered");
	} finally {
		await h.close();
	}
});
