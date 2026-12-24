"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const core = require("../extensions/scheduler/scheduler-core.cjs");
const { liveAttempts } = require("../extensions/scheduler/scheduler-coordination.cjs");
const { harness, until } = require("./helpers/runtime-harness.cjs");

const ROOT = path.resolve(__dirname, "..");
const OWNER = path.join(ROOT, "owner.jsonl");
const OTHER = path.join(ROOT, "other.jsonl");
const DEAD_PID = 2147483647;

function running(overrides = {}, owner = OWNER, pid = DEAD_PID) {
	const now = new Date();
	const task = core.createScheduledTask({
		action: "shell", type: "once", schedule: "1h", command: "check CI", cwd: ROOT,
		scope: "session", sessionFile: OWNER, wakeOn: "failure", failurePrompt: "Handle the lost CI watch.",
		...overrides,
	}, now);
	core.markScheduledTaskRunning([task], task.id, now, {
		runOwner: { pid, sessionFile: owner ?? undefined, attemptId: task.id },
	});
	return task;
}

function context(h, sessionFile) {
	return { ...h.context, sessionManager: { getSessionFile: () => sessionFile } };
}

async function runtime(tasks, overrides) {
	const h = await harness(ROOT, async () => { h.reruns++; throw new Error("must not replay"); }, overrides);
	h.reruns = 0;
	await fs.writeFile(h.stateFile, JSON.stringify({ version: 1, tasks }));
	return h;
}

for (const scope of ["session", "cwd", "global"]) {
	test(`interrupted ${scope} shell wake waits for its execution owner and is only sent once`, async () => {
		// Recovering a shared record does not make this session its owner.
		const h = await runtime([running({ scope, sessionFile: scope === "session" ? OWNER : undefined })]);
		try {
			const other = context(h, OTHER);
			await h.events.session_start({}, other);
			const [recovered] = await h.tasks();
			assert.equal(recovered.status, "failed");
			assert.equal(recovered.runOwner, undefined);
			assert.equal(recovered.history[0].outcome.status, "interrupted");
			assert.equal(recovered.history[0].ownerSessionFile, OWNER);
			assert.equal(recovered.history[0].wakeDisposition, "pending");
			assert.equal(h.wakes.length, 0);

			const owner = context(h, OWNER);
			await h.events.session_shutdown({}, other);
			await h.events.session_start({}, owner);
			await until(async () => (await h.tasks())[0].history[0].wakeDisposition === "delivered", "sent once the session has started");
			await h.events.session_shutdown({}, owner);
			await h.events.session_start({}, owner);
			assert.equal(h.wakes.length, 1);
			assert.match(h.wakes[0].text, /interrupted[\s\S]*Handle the lost CI watch\./);
			assert.doesNotMatch(h.wakes[0].text, /Exit code:/);
			assert.equal((await h.tasks())[0].history[0].wakeDisposition, "delivered");
			assert.equal(h.reruns, 0);
		} finally { await h.close(); }
	});
}

test("nonmatching policies leave one message for the owner without waking the agent", async () => {
	const pending = ["never", "success", "change"].map(wakeOn => running({ scope: "global", sessionFile: undefined, wakeOn }));
	const h = await runtime(pending);
	const other = context(h, OTHER);
	const owner = context(h, OWNER);
	try {
		await h.events.session_start({}, other);
		assert.equal(h.messages.length, 0);
		assert.ok((await h.tasks()).every(t => t.history[0].wakeDisposition === "pending"));
		await h.events.session_shutdown({}, other);
		await h.events.session_start({}, owner);
		await h.events.session_shutdown({}, owner);
		await h.events.session_start({}, owner);
		assert.equal(h.wakes.length, 0);
		assert.equal(h.messages.length, pending.length);
		for (const { message, options } of h.messages) {
			assert.equal(options.triggerTurn, false);
			assert.match(message.content, /interrupted[\s\S]*not retried/);
			assert.doesNotMatch(message.content, /Handle the lost CI watch\./);
		}
		for (const task of await h.tasks()) {
			assert.equal(task.history[0].wakeDisposition, "notified");
			assert.equal(task.result.wakeDisposition, "notified");
		}
		assert.equal(h.reruns, 0);
	} finally { await h.close(); }
});

test("periodic recovery wakes or notifies the owner but skips ineligible attempts", async (t) => {
	let refresh;
	const disabled = running();
	disabled.enabled = false;
	const cancelled = running();
	core.cancelScheduledTask([cancelled], cancelled.id);
	const superseded = running();
	core.updateScheduledTask([superseded], superseded.id, { command: "a different check" });
	const h = await runtime([], { setInterval(fn) { refresh = fn; return { unref() {} }; }, clearInterval() {} });
	try {
		await h.events.session_start({}, context(h, OWNER));
		const task = running({ wakeOn: "always", failurePrompt: undefined });
		task.expiresAt = new Date(Date.now() - 1000).toISOString();
		const passive = running({ wakeOn: "never" });
		// This process's PID alone does not prove that an attempt is alive.
		const alive = running({}, OWNER, process.pid);
		liveAttempts.set(alive.id, { revision: Infinity });
		t.after(() => liveAttempts.delete(alive.id));
		const controls = [disabled, running({ type: "interval" }), running({ scope: "global" }, null), cancelled, superseded, alive];
		const state = JSON.parse(await fs.readFile(h.stateFile, "utf8"));
		await fs.writeFile(h.stateFile, JSON.stringify({ ...state, revision: state.revision + 1, tasks: [task, passive, ...controls] }));
		await refresh();
		await refresh();
		const [recovered, notified, ...others] = await h.tasks();
		assert.equal(h.wakes.length, 1);
		assert.equal(h.messages.filter(({ options }) => !options.triggerTurn).length, 1);
		assert.equal(notified.history[0].wakeDisposition, "notified");
		assert.match(h.wakes[0].text, /interrupted[\s\S]*Review this scheduled shell command/);
		assert.equal(recovered.status, "expired");
		assert.equal(recovered.history[0].wakeDisposition, "delivered");
		assert.equal(others[1].status, "pending");
		const recoveredCancellation = others.find(t => t.id === cancelled.id);
		assert.equal(recoveredCancellation.status, "cancelled");
		assert.equal(recoveredCancellation.runOwner, undefined);
		assert.equal(recoveredCancellation.history[0].outcome.status, "cancelled");
		assert.equal(others.at(-1).status, "running");
		assert.ok(others.slice(0, -1).every(t => t.history[0].wakeDisposition === "not-requested"));
		assert.equal(h.reruns, 0);
	} finally { await h.close(); }
});

test("two owner runtimes racing on the same store only dispatch one wake", async () => {
	const h = await runtime([running()]);
	let peer;
	try {
		peer = await harness(ROOT, async () => assert.fail("must not replay"), {
			process: { ...process, env: { ...process.env, PI_SCHEDULER_STATE_FILE: h.stateFile } },
		});
		await Promise.all([
			h.events.session_start({}, context(h, OWNER)),
			peer.events.session_start({}, context(peer, OWNER)),
		]);
		await until(async () => (await h.tasks())[0].history[0].wakeDisposition === "delivered", "one of them sent it");
		await Promise.all([h.settle(), peer.settle()]);
		assert.equal(h.wakes.length + peer.wakes.length, 1);
		assert.equal((await h.tasks())[0].history[0].wakeDisposition, "delivered");
		assert.equal(h.reruns, 0);
	} finally {
		try { await peer?.close(); } finally { await h.close(); }
	}
});

test("changing the command before its owner returns suppresses a queued interruption", async () => {
	const h = await runtime([running({ scope: "global", sessionFile: undefined })]);
	const other = context(h, OTHER);
	try {
		await h.events.session_start({}, other);
		const [task] = await h.tasks();
		assert.equal(task.history[0].wakeDisposition, "pending");
		const state = JSON.parse(await fs.readFile(h.stateFile, "utf8"));
		core.updateScheduledTask(state.tasks, task.id, { command: "new command" });
		await fs.writeFile(h.stateFile, JSON.stringify({ ...state, revision: state.revision + 1 }));
		await h.events.session_shutdown({}, other);
		await h.events.session_start({}, context(h, OWNER));
		assert.equal(h.wakes.length, 0);
		assert.equal((await h.tasks())[0].history[0].wakeDisposition, "suppressed");
	} finally { await h.close(); }
});

test("failed wake enqueue is recorded without retrying the delivery or command", async () => {
	const h = await runtime([running()]);
	let deliveries = 0;
	h.wakes.push = () => { deliveries++; throw new Error("queue unavailable"); };
	const owner = context(h, OWNER);
	try {
		await h.events.session_start({}, owner);
		await until(async () => (await h.tasks())[0].history[0].wakeDisposition === "failed", "send failed");
		await h.events.session_shutdown({}, owner);
		await h.events.session_start({}, owner);
		const [task] = await h.tasks();
		assert.equal(task.history[0].wakeDisposition, "failed");
		assert.equal(task.history[0].wakeError, "queue unavailable");
		assert.equal(deliveries, 1);
		assert.equal(h.reruns, 0);
	} finally { await h.close(); }
});
