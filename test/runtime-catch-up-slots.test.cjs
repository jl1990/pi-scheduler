"use strict";

const test = require("node:test");
const { setTimeout: sleep } = require("node:timers/promises");
const assert = require("node:assert/strict");
const core = require("../extensions/scheduler/scheduler-core.cjs");
const { until } = require("./helpers/runtime-harness.cjs");
const { clock, sharedState } = require("./helpers/shared-state.cjs");
const { disposition, cron, limitTimer, assertUnclaimed, discover } = require("./helpers/prompt-holds.cjs");

const overduePrompt = { action: "prompt", prompt: "overdue", schedule: "* * * * *", due: -61_000 };
const overdueShell = { action: "shell", command: "check", schedule: "0 0 29 2 *", due: -2 * 3_600_000 };

test("a missed cron prompt that has to wait does not delay the other missed cron tasks", async (t) => {
	// A tick during the test, of a full minute or at midnight, would change the order.
	const missedPrompt = { ...overduePrompt, schedule: "0 0 29 2 *" };
	for (const [max, commands] of [["5", 1], ["1", 0]]) await t.test(`catch up ${max}`, async (t) => {
		const shared = await sharedState(t, { tasks: [cron(missedPrompt), cron(overdueShell)] });
		const limit = limitTimer();
		const ran = [];
		const notes = [];
		const h = await shared.open({ sandbox: limit.sandbox, env: { PI_SCHEDULER_CATCHUP_MAX: max }, exec: async (...args) => { ran.push(args); return { code: 0, stdout: "", stderr: "" }; } });
		h.context.hasUI = true;
		h.context.ui = { notify: (text) => { if (/Catching up/.test(text)) notes.push(text); }, setWidget() {} };
		await h.start("startup");
		await sleep(50);
		await h.refresh();
		await sleep(50);
		assert.equal(ran.length, commands, "the limit still counts the prompt, which was missed last");
		assertUnclaimed((await shared.read()).tasks[0]);
		assert.equal(notes.length, commands);
		await discover(h, "startup");
		limit.expire();
		await h.refresh();
		await until(() => h.turns().length === 1, "caught up after the launch");
		h.context.isIdle = () => false;
		await h.refresh();
		await sleep(50);
		assert.equal(h.turns().length, 1);
		assert.equal(ran.length, commands);
		assert.equal(notes.length, commands + 1, "each task is announced once");
	});
});

function missed(seconds, input) {
	const at = new Date(Date.now() - seconds * 1000);
	at.setMilliseconds(0);
	const schedule = [at.getSeconds(), at.getMinutes(), at.getHours(), "* * *"].join(" ");
	return cron({ ...input, schedule, due: at.getTime() - Date.now() });
}

for (const waiting of [false, true]) test(`a busy cron command leaves its catch-up slot free${waiting ? " but keeps the prompt's slot" : ""}`, async (t) => {
	const busy = missed(60, overdueShell);
	const tasks = [busy, missed(3593, { ...overdueShell, command: "next" }), missed(3595, overdueShell)];
	if (waiting) tasks.unshift(missed(30, overduePrompt));
	const shared = await sharedState(t, { tasks });
	const release = await shared.store.tryLockCommand(busy.id);
	const ran = [];
	let ahead = 0;
	const h = await shared.open({
		env: { PI_SCHEDULER_CATCHUP_WINDOW_H: "1", PI_SCHEDULER_CATCHUP_MAX: waiting ? "2" : "1" },
		sandbox: { Date: clock(() => ahead) },
		exec: async (_shell, args) => { ran.push(args.at(-1)); return { code: 0, stdout: "", stderr: "" }; },
	});
	try {
		await h.start(waiting ? "startup" : "resume");
		await h.settle();
		assert.deepEqual(ran, ["next"], "the next eligible command runs before its window closes");
		assert.deepEqual(h.turns(), []);
	} finally {
		await release();
	}
	ahead = 10_000;
	if (waiting) {
		await discover(h, "startup");
		await h.events.agent_start({}, h.context);
	}
	await h.refresh();
	await h.settle();
	if (waiting) await until(() => h.turns().length === 1, "the prompt kept its place");
	assert.deepEqual(ran, ["next"], "releasing the lock does not grant another slot");
});

test("another Pi claiming the first cron leaves time to catch up the next one", async (t) => {
	const shared = await sharedState(t);
	const hooks = {};
	let ahead = 0;
	const h = await shared.open({
		env: { PI_SCHEDULER_CATCHUP_WINDOW_H: "1", PI_SCHEDULER_CATCHUP_MAX: "1" },
		sandbox: { Date: clock(() => ahead) }, hooks,
	});
	await h.start();
	const first = missed(30, { message: "first" });
	await shared.write({ revision: 5, tasks: [first, missed(3593, { message: "next" }), missed(3595, { message: "over limit" })] });
	hooks.beforeTransact = async () => {
		hooks.beforeTransact = undefined;
		await shared.store.transact((tasks) => {
			core.markScheduledTaskRunning(tasks, first.id);
			core.markScheduledTaskCompleted(tasks, first.id);
		});
	};
	await h.refresh();
	await h.settle();
	ahead = 10_000;
	await h.refresh();
	await h.settle();
	assert.deepEqual(h.shown(), ["🔔 next"]);
	assert.deepEqual((await shared.read()).tasks.map((task) => task.runCount), [1, 1, 0]);
});

test("a command lock error leaves the last cron catch-up slot for a notification", async (t) => {
	const shared = await sharedState(t, { tasks: [
		missed(30, overdueShell),
		missed(3593, { action: "notify", message: "reminder" }),
		missed(3595, { action: "notify", message: "over limit" }),
	] });
	let ahead = 0;
	const h = await shared.open({
		env: { PI_SCHEDULER_CATCHUP_WINDOW_H: "1", PI_SCHEDULER_CATCHUP_MAX: "1" },
		sandbox: { Date: clock(() => ahead) },
		modules: {
			"./task-store.cjs": (mod) => ({
				createTaskStore(options) {
					return { ...mod.createTaskStore(options), async tryLockCommand() {
						throw Object.assign(new Error("Cannot check lock"), { commandLock: true });
					} };
				},
			}),
		},
	});
	const notices = [];
	h.context.hasUI = true;
	h.context.ui = { notify: (text) => notices.push(text), setWidget() {} };
	await h.start();
	await h.settle();
	ahead = 10_000;
	await h.refresh();
	await h.settle();
	assert.deepEqual(notices.filter((text) => text === "reminder"), ["reminder"]);
	assert.deepEqual((await shared.read()).tasks.map((task) => task.runCount), [0, 1, 0]);
});

for (const slots of [1, 2]) test(`a cron command that is no longer busy does not take the slot of a waiting prompt: ${slots} left`, async (t) => {
	const busy = missed(30, overdueShell);
	const shared = await sharedState(t, { tasks: [busy, missed(60, overduePrompt), missed(90, { ...overdueShell, command: "next" })] });
	const release = await shared.store.tryLockCommand(busy.id);
	const ran = [];
	const h = await shared.open({
		env: { PI_SCHEDULER_CATCHUP_MAX: String(slots) },
		exec: async (_shell, args) => { ran.push(args.at(-1)); return { code: 0, stdout: "", stderr: "" }; },
	});
	await h.start("startup");
	await h.settle();
	const others = slots === 2 ? ["next"] : [];
	assert.deepEqual(ran, others);
	await release();
	await h.refresh();
	await h.settle();
	await discover(h, "startup");
	await h.events.agent_start({}, h.context);
	await h.refresh();
	await h.settle();
	await until(() => h.turns().length === 1, "the prompt kept its slot");
	assert.deepEqual(ran, others);
});

test("cron catch-up still runs newest first when a waiting prompt and a busy command both fit", async (t) => {
	const busy = missed(30, overdueShell);
	const shared = await sharedState(t, { tasks: [busy, missed(60, overduePrompt)] });
	const claims = [];
	const h = await shared.open({
		env: { PI_SCHEDULER_CATCHUP_MAX: "2" },
		hooks: {
			afterTransact({ tasks }) {
				const running = tasks.find((task) => task.status === "running");
				if (running) claims.push(running.action);
			},
		},
	});
	const release = await shared.store.tryLockCommand(busy.id);
	try {
		await h.start("startup");
		await h.settle();
		assert.deepEqual(claims, []);
	} finally {
		await release();
	}
	await discover(h, "startup");
	await h.events.agent_start({}, h.context);
	await h.refresh();
	await h.settle();
	assert.deepEqual(claims, ["shell", "prompt"]);
});

test("a slow cron command does not cost a waiting prompt its catch-up window", async (t) => {
	let ahead = 0;
	const shared = await sharedState(t, { tasks: [
		missed(3580, overduePrompt), missed(3590, overdueShell), missed(3595, overdueShell),
	] });
	const ran = [];
	const h = await shared.open({
		env: { PI_SCHEDULER_CATCHUP_WINDOW_H: "1", PI_SCHEDULER_CATCHUP_MAX: "2" },
		sandbox: { Date: clock(() => ahead) },
		exec: async (_shell, args) => {
			ran.push(args.at(-1));
			await discover(h, "startup");
			await h.events.agent_start({}, h.context);
			ahead += 30_000;
			return { code: 0, stdout: "", stderr: "" };
		},
	});
	await h.start("startup");
	await h.settle();
	await h.refresh();
	await h.settle();
	assert.deepEqual((await shared.read()).tasks.map(task => task.runCount), [1, 1, 0]);
	assert.equal(ran.length, 1);
	await until(() => h.turns().length === 1, "the eligible prompt ran once");
});

test("a prompt that the user sends during the catch-up does not delay the commands behind it", async (t) => {
	const shared = await sharedState(t, { tasks: [
		cron({ ...overdueShell, command: "first", schedule: "* * * * *" }),
		cron({ ...overduePrompt, schedule: "0 * * * *", due: -61 * 60_000 }),
		cron({ ...overdueShell, command: "last" }),
	] });
	const ran = [];
	const h = await shared.open({ sandbox: limitTimer().sandbox, exec: async (_shell, args) => {
		ran.push(args.at(-1));
		await h.events.input({ type: "input", text: "question", source: "interactive" }, h.context);
		return { code: 0, stdout: "", stderr: "" };
	} });
	await h.start("resume");
	await until(() => ran.length === 2, "both commands ran");
	assert.deepEqual(h.turns(), []);
	assertUnclaimed((await shared.read()).tasks[1]);
});

test("a missed cron prompt does not wait until its catch-up window has closed", async (t) => {
	for (const [name, missed, later] of [["nearly over", 3_598_000, 0], ["over during the wait", 3_570_000, 20_000]]) await t.test(name, async (t) => {
		let ahead = 0;
		const task = cron({ ...overduePrompt, schedule: "0 0 1 1 *", due: -missed });
		const shared = await sharedState(t, { tasks: [task] });
		const { sandbox } = limitTimer();
		const h = await shared.open({ env: { PI_SCHEDULER_CATCHUP_WINDOW_H: "1" }, sandbox: { ...sandbox, Date: clock(() => ahead) } });
		await h.start("startup");
		await sleep(30);
		if (later) assertUnclaimed((await shared.read()).tasks[0]);
		ahead = later;
		await h.refresh();
		await until(async () => disposition((await shared.read()).tasks[0]) === "pending", "claimed, and its wake waits");
		assert.deepEqual(h.turns(), []);
	});
});

test("a cron prompt that nothing could catch up later does not wait to be claimed", async (t) => {
	for (const [name, value] of [["PI_SCHEDULER_CATCHUP_MAX", "0"], ["PI_SCHEDULER_CATCHUP_WINDOW_H", "0"]]) await t.test(name, async (t) => {
		const task = cron({ ...overduePrompt, schedule: "* * * * * *", due: 0, maxRuns: 1 });
		const shared = await sharedState(t, { tasks: [task] });
		const { sandbox } = limitTimer();
		const old = await shared.open({ sandbox, env: { [name]: value } });
		await old.events.input({ type: "input", text: "question", source: "interactive" }, old.context);
		await old.start("resume");
		await until(async () => disposition((await shared.read()).tasks[0]) === "pending", "claimed at its time");
		await old.stop("reload");
		const next = await shared.open({ sandbox, env: { [name]: value } });
		next.context.sessionManager = old.context.sessionManager;
		await next.start("reload");
		await next.events.agent_start({}, next.context);
		await next.events.agent_settled({}, next.context);
		await until(() => next.turns().length === 1, "sent by the next instance");
	});
});
