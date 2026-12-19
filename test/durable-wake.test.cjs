"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { harness, controlledTimers, until } = require("./helpers/runtime-harness.cjs");

const ROOT = path.resolve(__dirname, "..");
const OWNER = path.join(ROOT, "owner.jsonl");
const OTHER = path.join(ROOT, "other.jsonl");
const DEAD_PID = 2147483647;
const readState = async runtime => JSON.parse(await fs.readFile(runtime.stateFile, "utf8"));
const turns = runtime => runtime.messages.filter(({ options }) => options?.triggerTurn);

async function finishWhileBusy(input, exec, cleanShutdown = false) {
	const timers = controlledTimers();
	const runtime = await harness(ROOT, exec, timers.sandbox);
	runtime.context.sessionManager.getSessionFile = () => OWNER;
	runtime.context.isIdle = () => false;
	try {
		await runtime.start();
		await runtime.call("schedule_task", { schedule: "0.02s", ...input });
		await timers.runNext(runtime);
		assert.equal(turns(runtime).length, 0);
		assert.equal((await runtime.tasks())[0].history[0].wakeDisposition, "pending");
		// Copy the actual on-disk state before harness cleanup can suppress the wake.
		if (cleanShutdown) await runtime.events.session_shutdown({}, runtime.context);
		const state = await readState(runtime);
		for (const wake of state.pendingWakes ?? []) wake.pid = DEAD_PID;
		return state;
	} finally { await runtime.close(); }
}

async function restart(state, sessionFile, exec, check) {
	const runtime = await harness(ROOT, exec);
	runtime.context.sessionManager.getSessionFile = () => sessionFile;
	try {
		await fs.writeFile(runtime.stateFile, JSON.stringify(state));
		await runtime.start();
		await runtime.settle();
		await check(runtime);
		await runtime.events.session_shutdown({}, runtime.context);
		return await readState(runtime);
	} finally { await runtime.close(); }
}

for (const input of [
	{ action: "shell", command: "check", wakeOn: "always", followUpPrompt: "Inspect this result", scope: "global" },
	{ action: "prompt", prompt: "Inspect this result" },
	{ action: "message", message: "Inspect this result", triggerTurn: true },
]) {
	test(`a completed ${input.action} wake survives a crash and reaches only its owner once`, async () => {
		let runs = 0;
		const exec = async () => {
			runs++;
			return { code: 0, stdout: "original output", stderr: "" };
		};
		const snapshot = await finishWhileBusy(input, exec);
		assert.equal(snapshot.pendingWakes?.length, 1);
		assert.ok(Math.abs(Date.now() - Date.parse(snapshot.pendingWakes[0].createdAt)) < 60_000);
		const pending = await restart(snapshot, OTHER, exec, async runtime => {
			assert.equal(turns(runtime).length, 0);
			assert.equal((await runtime.tasks())[0].history[0].wakeDisposition, "pending");
		});
		const delivered = await restart(pending, OWNER, exec, async runtime => {
			await until(async () => (await runtime.tasks())[0].result.wakeDisposition === "delivered", "owner delivery");
			assert.equal(turns(runtime).length, 1);
			const [{ message }] = turns(runtime);
			assert.match(message.content, /Inspect this result/);
			if (input.action === "shell") assert.match(message.content, /original output/);
			assert.equal((await runtime.tasks())[0].history[0].wakeDisposition, "delivered");
		});
		assert.deepEqual(delivered.pendingWakes ?? [], []);
		await restart(delivered, OWNER, exec, runtime => assert.equal(turns(runtime).length, 0));
		assert.equal(runs, input.action === "shell" ? 1 : 0);
	});
}

test("a clean shutdown suppresses a held wake across restarts", async () => {
	const snapshot = await finishWhileBusy({ action: "prompt", prompt: "Do not replay" }, undefined, true);
	assert.equal(snapshot.tasks[0].history[0].wakeDisposition, "session-suppressed");
	assert.deepEqual(snapshot.pendingWakes ?? [], []);
	await restart(snapshot, OWNER, undefined, runtime => assert.equal(turns(runtime).length, 0));
});

test("refresh takes over only after the previous process dies, even without a revision change", async () => {
	const state = await finishWhileBusy({ action: "prompt", prompt: "recover" });
	state.pendingWakes[0].pid = process.ppid;
	let refresh;
	const runtime = await harness(ROOT, undefined, {
		setInterval(fn) { refresh = fn; return {}; },
		clearInterval() {},
	});
	runtime.context.sessionManager.getSessionFile = () => OWNER;
	runtime.context.isIdle = () => false;
	try {
		await fs.writeFile(runtime.stateFile, JSON.stringify(state));
		await runtime.start();
		await refresh();
		const snapshot = await readState(runtime);
		assert.equal(snapshot.pendingWakes[0].pid, process.ppid);
		snapshot.pendingWakes[0].pid = DEAD_PID;
		await fs.writeFile(runtime.stateFile, JSON.stringify(snapshot));
		await refresh();
		assert.equal((await readState(runtime)).pendingWakes[0].pid, process.pid);
		assert.equal(turns(runtime).length, 0);
		runtime.context.isIdle = () => true;
		await runtime.events.agent_settled({}, runtime.context);
		await until(() => turns(runtime).length === 1, "recovered after refresh");
	} finally { await runtime.close(); }
});

test("a session without a file holds its wake in memory only", async () => {
	const timers = controlledTimers();
	const runtime = await harness(ROOT, undefined, timers.sandbox);
	runtime.context.sessionManager.getSessionFile = () => undefined;
	runtime.context.isIdle = () => false;
	try {
		await runtime.start();
		await runtime.call("schedule_task", { action: "prompt", scope: "global", schedule: "0.02s", prompt: "private" });
		await timers.runNext(runtime);
		assert.deepEqual((await readState(runtime)).pendingWakes, []);
		runtime.context.isIdle = () => true;
		await runtime.events.agent_settled({}, runtime.context);
		await timers.runNext(runtime);
		assert.equal(turns(runtime).length, 1);
	} finally { await runtime.close(); }
});

for (const legacy of [false, true]) {
	test(`a reused PID recovers a ${legacy ? "legacy" : "previous instance's"} wake`, async () => {
		const state = await finishWhileBusy({ action: "prompt", prompt: "recover after restart" });
		const [wake] = state.pendingWakes;
		assert.ok(wake.instanceId);
		wake.pid = process.pid;
		if (legacy) {
			delete wake.instanceId;
			delete wake.createdAt;
		}
		await restart(state, OWNER, undefined, async runtime => {
			await until(async () => (await readState(runtime)).pendingWakes.length === 0, "wake acknowledged");
			assert.equal(turns(runtime).length, 1);
			assert.equal((await runtime.tasks())[0].result.wakeDisposition, "delivered");
		});
	});
}

test("two live schedulers in one process cannot steal each other's pending wakes", async () => {
	const timers = controlledTimers();
	const first = await harness(ROOT, undefined, timers.sandbox);
	first.context.isIdle = () => false;
	first.context.sessionManager.getSessionFile = () => OWNER;
	try {
		await first.start();
		await first.call("schedule_task", { action: "prompt", schedule: "0.02s", prompt: "busy" });
		await timers.runNext(first);
		const original = await readState(first);
		const after = await restart(original, OWNER, undefined, runtime => assert.equal(turns(runtime).length, 0));
		assert.deepEqual(after.pendingWakes, original.pendingWakes);
	} finally { await first.close(); }
});

test("a live scheduler in this process keeps its own old wake when another one starts", async () => {
	const timers = controlledTimers();
	const first = await harness(ROOT, undefined, timers.sandbox);
	first.context.isIdle = () => false;
	first.context.sessionManager.getSessionFile = () => OWNER;
	try {
		await first.start();
		await first.call("schedule_task", { action: "prompt", schedule: "0.02s", prompt: "busy" });
		await timers.runNext(first);
		const original = await readState(first);
		original.pendingWakes[0].createdAt = new Date(Date.now() - 8 * 86400000).toISOString();
		const after = await restart(original, OTHER, undefined, runtime => assert.equal(turns(runtime).length, 0));
		assert.deepEqual(after.pendingWakes, original.pendingWakes);
	} finally { await first.close(); }
});

test("refresh expires an old orphaned wake instead of delivering it", async () => {
	const state = await finishWhileBusy({ action: "prompt", prompt: "too late" });
	state.pendingWakes[0].pid = process.ppid;
	let refresh;
	const runtime = await harness(ROOT, undefined, {
		setInterval(fn) { refresh = fn; return {}; },
		clearInterval() {},
	});
	runtime.context.sessionManager.getSessionFile = () => OWNER;
	try {
		await fs.writeFile(runtime.stateFile, JSON.stringify(state));
		await runtime.start();
		const snapshot = await readState(runtime);
		assert.equal(snapshot.pendingWakes.length, 1);
		snapshot.pendingWakes[0].pid = DEAD_PID;
		snapshot.pendingWakes[0].createdAt = new Date(Date.now() - 8 * 86400000).toISOString();
		await fs.writeFile(runtime.stateFile, JSON.stringify(snapshot));
		await refresh();
		assert.deepEqual((await readState(runtime)).pendingWakes, []);
		assert.equal((await runtime.tasks())[0].history[0].wakeDisposition, "expired");
		assert.equal(turns(runtime).length, 0);
	} finally { await runtime.close(); }
});

for (const [label, change] of [
	["whose PID now belongs to another program", (wake) => { wake.pid = process.ppid; }],
	["of another session", (wake) => { wake.pid = DEAD_PID; wake.sessionFile = OTHER; }],
]) {
	test(`refresh expires an old wake ${label} without a session restart`, async () => {
		const state = await finishWhileBusy({ action: "prompt", prompt: "too late" });
		state.pendingWakes[0].pid = process.ppid;
		let refresh;
		const runtime = await harness(ROOT, undefined, {
			setInterval(fn) { refresh = fn; return {}; },
			clearInterval() {},
		});
		runtime.context.sessionManager.getSessionFile = () => OWNER;
		try {
			await fs.writeFile(runtime.stateFile, JSON.stringify(state));
			await runtime.start();
			const snapshot = await readState(runtime);
			assert.equal(snapshot.pendingWakes.length, 1);
			change(snapshot.pendingWakes[0]);
			snapshot.pendingWakes[0].createdAt = new Date(Date.now() - 8 * 86400000).toISOString();
			await fs.writeFile(runtime.stateFile, JSON.stringify(snapshot));
			await refresh();
			assert.deepEqual((await readState(runtime)).pendingWakes, []);
			assert.equal((await runtime.tasks())[0].history[0].wakeDisposition, "expired");
			assert.equal(turns(runtime).length, 0);
		} finally { await runtime.close(); }
	});
}

test("refresh keeps an old wake that a live scheduler in this process holds", async () => {
	const timers = controlledTimers();
	const first = await harness(ROOT, undefined, timers.sandbox);
	first.context.isIdle = () => false;
	first.context.sessionManager.getSessionFile = () => OWNER;
	let refresh;
	const second = await harness(ROOT, undefined, { setInterval(fn) { refresh = fn; return {}; }, clearInterval() {} });
	second.context.sessionManager.getSessionFile = () => OWNER;
	try {
		await first.start();
		await first.call("schedule_task", { action: "prompt", schedule: "0.02s", prompt: "busy" });
		await timers.runNext(first);
		const state = await readState(first);
		state.pendingWakes[0].createdAt = new Date(Date.now() - 8 * 86400000).toISOString();
		await fs.writeFile(second.stateFile, JSON.stringify(state));
		await second.start();
		await refresh();
		assert.deepEqual((await readState(second)).pendingWakes, state.pendingWakes);
	} finally {
		await second.close();
		await first.close();
	}
});
