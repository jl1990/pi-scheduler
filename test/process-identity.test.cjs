"use strict";

// The OS can give the PID of a dead Pi to another program. An owner is only
// taken for dead when what was saved about its process proves it.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const core = require("../extensions/scheduler/scheduler-core.cjs");
const { createProcessTable, isProcessAlive, processIdentity } = require("../extensions/scheduler/scheduler-coordination.cjs");
const { until } = require("./helpers/runtime-harness.cjs");
const { DEAD_PID, SESSION, makeRunning, makeTask, sharedState } = require("./helpers/shared-state.cjs");

const onLinux = { skip: !fs.existsSync("/proc/self/stat") && "needs /proc" };

// A program that is alive with a PID that a dead Pi could have had.
async function otherProgram(t) {
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	await once(child, "spawn");
	t.after(() => child.kill("SIGKILL"));
	return child.pid;
}

function startOf(pid) {
	return fs.readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "").split(" ")[19];
}

function makeWake(task, owner) {
	return { taskId: task.id, attemptId: "saved", sessionFile: SESSION, action: "prompt", content: "saved wake", createdAt: new Date().toISOString(), instanceId: "dead", ...owner };
}

test("a running task whose dead owner's PID belongs to another program is recovered", onLinux, async (t) => {
	const pid = await otherProgram(t);
	const running = (start) => makeRunning({ type: "interval" }, { pid, process: { ...processIdentity, pid, start } });
	const shared = await sharedState(t, { tasks: [running("1"), running(startOf(pid))] });
	const h = await shared.open();
	await h.start();
	assert.deepEqual((await shared.read()).tasks.map((task) => task.status), ["pending", "running"]);
	const [, alive] = (await shared.read()).tasks;
	await shared.write({ revision: 9, tasks: [running("1"), alive] });
	await h.refresh();
	assert.deepEqual((await shared.read()).tasks.map((task) => task.status), ["pending", "running"]);
});

test("a wake whose dead owner's PID belongs to another program is delivered", onLinux, async (t) => {
	const pid = await otherProgram(t);
	const task = makeTask({ action: "prompt", prompt: "hi", due: 60_000 });
	const owned = (start) => makeWake(task, { pid, process: { ...processIdentity, pid, instanceId: "dead", start } });
	const shared = await sharedState(t, { tasks: [task], pendingWakes: [owned(startOf(pid))] });
	const h = await shared.open();
	await h.start();
	await h.refresh();
	assert.deepEqual(h.turns(), []);
	await shared.write({ revision: 9, tasks: [task], pendingWakes: [owned("1")] });
	await h.refresh();
	await until(() => h.turns().length === 1, "wake delivered");
});

test("a new run and its wake save which process owns them", async (t) => {
	const shared = await sharedState(t, { tasks: [makeTask({ action: "shell", command: "x", wakeOn: "always", followUpPrompt: "Look.", due: -1000 })] });
	let owner;
	const h = await shared.open({ exec: async () => {
		[{ runOwner: owner }] = (await shared.read()).tasks;
		return { code: 0, stdout: "", stderr: "" };
	} });
	h.context.isIdle = () => false;
	await h.start();
	await until(async () => (await shared.read()).pendingWakes.length === 1, "wake saved");
	assert.deepEqual(owner.process, processIdentity);
	const [wake] = (await shared.read()).pendingWakes;
	assert.deepEqual(wake.process, { ...processIdentity, instanceId: wake.instanceId });
	assert.equal(isProcessAlive(wake), true);

	// The next scheduler to recover it takes the place of the first one.
	await shared.write({ ...(await shared.read()), pendingWakes: [{ ...wake, pid: DEAD_PID }] });
	const next = await shared.open();
	next.context.isIdle = () => false;
	await next.start();
	const [taken] = (await shared.read()).pendingWakes;
	assert.notEqual(taken.instanceId, wake.instanceId);
	assert.deepEqual(taken.process, { ...processIdentity, instanceId: taken.instanceId });
});

// 0.11.1 keeps the fields it does not know when it takes over a wake.
test("a wake that an older version took over is not judged by its earlier owner", onLinux, async (t) => {
	const pid = await otherProgram(t);
	const process = { ...processIdentity, pid, instanceId: "dead", start: "1" };
	assert.equal(isProcessAlive({ pid, instanceId: "dead", process }), false);
	assert.equal(isProcessAlive({ pid, instanceId: "older version", process }), true);
	assert.equal(isProcessAlive({ pid, instanceId: "dead", process: { ...process, pid: DEAD_PID } }), true);
});

test("the state file keeps the process of an owner", async (t) => {
	const task = makeRunning({}, { process: processIdentity });
	assert.deepEqual(core.sanitizeTasks([structuredClone(task)])[0].runOwner, task.runOwner);
	const shared = await sharedState(t, { tasks: [task], pendingWakes: [makeWake(task, { pid: DEAD_PID, process: processIdentity })] });
	await shared.store.transact(() => {});
	const state = await shared.read();
	assert.deepEqual(state.tasks[0].runOwner.process, processIdentity);
	assert.deepEqual(state.pendingWakes[0].process, processIdentity);
});

// A computer as the scheduler sees it. This process is alive, and its PID has been used before.
const FILES = {
	"/etc/machine-id": `${"a".repeat(32)}\n`,
	"/proc/sys/kernel/hostname": "laptop\n",
	"/proc/sys/kernel/random/boot_id": "this boot\n",
	"/proc/self/stat": `${process.pid} (a) b (c)) S ${"0 ".repeat(18)}500 0 0\n`,
};
const NAMESPACES = { "/proc/self/ns/pid": 7, "/proc/self/ns/time": 8 };

function computer(files = {}, namespaces = {}) {
	const all = { ...FILES, [`/proc/${process.pid}/stat`]: FILES["/proc/self/stat"], ...files };
	const inodes = { ...NAMESPACES, ...namespaces };
	return createProcessTable({
		readFileSync(file) {
			if (all[file] === undefined) throw Object.assign(new Error(file), { code: "ENOENT" });
			return all[file];
		},
		statSync(file, options) {
			if (inodes[file]) return { ino: inodes[file] };
			assert.equal(options?.throwIfNoEntry, false);
		},
	});
}

test("the process is identified by its computer, boot and start", () => {
	const { processIdentity: identity } = computer();
	assert.equal(identity.pid, process.pid);
	assert.equal(identity.boot, "this boot");
	assert.equal(identity.start, "500");
	// Nothing in it tells which computer it is.
	assert.match(identity.host, /^[0-9a-f]{64}$/);
});

for (const [label, owner, files, alive] of [
	["that started at another time", { start: "499" }, {}, false],
	["of an earlier boot", { boot: "earlier boot" }, {}, false],
	["that is the same", {}, {}, true],
	["saved without its start", { start: undefined }, {}, true],
	["saved without its boot", { boot: undefined }, {}, true],
	["whose program has no known start", {}, { [`/proc/${process.pid}/stat`]: `${process.pid} (a) S 1\n` }, true],
	["of another computer or container", { host: "another", boot: "another", start: "499" }, {}, true],
	["that exits while it is looked up", { start: "499" }, { [`/proc/${process.pid}/stat`]: undefined }, true],
	["on a computer that tells nothing about processes", { host: undefined, boot: undefined, start: undefined }, { "/etc/machine-id": undefined }, true],
	["saved by a computer that tells nothing about processes", { host: undefined, boot: undefined, start: undefined }, {}, true],
]) {
	test(`an owner ${label} is ${alive ? "not taken for dead" : "dead"}`, () => {
		const { isProcessAlive: check, processIdentity: identity } = computer(files);
		assert.equal(check({ pid: process.pid, process: { ...identity, ...owner } }), alive);
	});
}

test("an owner saved without its process is only judged by its PID", () => {
	const { isProcessAlive: check } = computer();
	assert.equal(check({ pid: process.pid }), true);
	assert.equal(check({ pid: DEAD_PID }), false);
	assert.equal(check(undefined), false);
});

test("containers and computers do not share an identity", () => {
	const host = (...args) => computer(...args).processIdentity.host;
	const others = [
		host(),
		host({ "/etc/machine-id": `${"b".repeat(32)}\n` }),
		host({ "/proc/sys/kernel/hostname": "another\n" }),
		host({}, { "/proc/self/ns/pid": 9 }),
		// The start of a process also depends on the time namespace. Old kernels have none.
		host({}, { "/proc/self/ns/time": 9 }),
		host({}, { "/proc/self/ns/time": undefined }),
	];
	assert.equal(new Set(others).size, others.length);
});

test("an empty machine ID names no computer", () => {
	// Containers made from one image can share it with their host name.
	for (const id of ["", "\n", "uninitialized\n"]) assert.deepEqual(computer({ "/etc/machine-id": id }).processIdentity, { pid: process.pid });
});

test("a /proc of another PID namespace is not used", () => {
	assert.deepEqual(computer({ "/proc/self/stat": "3009139 (node) S 1 2 3\n" }).processIdentity, { pid: process.pid });
});
