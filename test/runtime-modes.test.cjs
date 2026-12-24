"use strict";

// When the scheduler may start a turn, and which tasks it may run: Pi's print
// and JSON modes, the start of a session, and a prompt Pi is still preparing.

const test = require("node:test");
const assert = require("node:assert/strict");
const core = require("../extensions/scheduler/scheduler-core.cjs");
const { until } = require("./helpers/runtime-harness.cjs");
const { DEAD_PID, SESSION, clock, makeTask, makeRunning, sharedState } = require("./helpers/shared-state.cjs");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const disposition = (task) => task.history?.at(-1)?.wakeDisposition;
const interrupted = () => makeRunning({ action: "shell", command: "deploy", wakeOn: "always", followUpPrompt: "Check the deploy." });
const cron = (input) => makeTask({ type: "cron", schedule: "*/5 * * * *", due: -12 * 60_000, ...input });

function savedWake(task) {
	const at = new Date().toISOString();
	task.history = [{ attemptId: "saved", startedAt: at, completedAt: at, durationMs: 0, outcome: { status: "success" }, wakeDisposition: "pending" }];
	return { taskId: task.id, attemptId: "saved", pid: DEAD_PID, sessionFile: SESSION, action: "prompt", content: "saved wake", createdAt: at };
}

test("the follow-up of an interrupted command is not sent while Pi is still starting the session", async (t) => {
	const shared = await sharedState(t, { tasks: [interrupted()] });
	const h = await shared.open();
	await h.start();
	assert.deepEqual(h.turns(), [], "Pi may still have the user's first prompt to send");
	assert.equal(disposition((await shared.read()).tasks[0]), "pending");
	await until(async () => disposition((await shared.read()).tasks[0]) === "delivered", "sent once Pi is done");
	assert.equal(h.turns().length, 1);
	assert.match(h.turns()[0], /interrupted[\s\S]*Check the deploy\./);
});

for (const mode of ["print", "json"]) {
	test(`${mode} mode leaves follow-ups for the next session`, async (t) => {
		const saved = makeTask({ action: "prompt", prompt: "saved wake", type: "interval" });
		const own = makeTask({ action: "shell", command: "check", wakeOn: "always", followUpPrompt: "Look.", due: -1000 });
		const shared = await sharedState(t, { tasks: [interrupted(), saved, own], pendingWakes: [savedWake(saved)] });
		const h = await shared.open({ mode });
		await h.start();
		await until(async () => (await shared.read()).tasks[2].history?.length === 1, "the session's own task still runs");
		await h.settle();
		for (const event of ["agent_end", "agent_settled"]) await h.events[event]({}, h.context);
		await h.refresh();
		await sleep(20);
		await h.stop();
		assert.deepEqual(h.turns(), []);
		assert.deepEqual((await shared.read()).tasks.map(disposition), ["pending", "pending", "pending"]);

		const next = await shared.open();
		await next.start();
		await until(async () => {
			// One wake per idle session, so let each turn settle.
			await next.events.agent_settled({}, next.context);
			return (await shared.read()).tasks.every((task) => disposition(task) === "delivered");
		}, "delivered by the next session");
		assert.equal(next.turns().length, 3);
	});

	test(`${mode} mode does not use up the prompts of its session`, async (t) => {
		const input = { type: "interval", schedule: "1h", due: -1000 };
		const shared = await sharedState(t, { tasks: [
			makeTask({ ...input, action: "prompt", prompt: "poll" }),
			makeTask({ ...input, action: "message", message: "turn", triggerTurn: true }),
			makeTask({ ...input, action: "message", message: "text", triggerTurn: false }),
			makeTask({ ...input, action: "prompt", prompt: "ends soon", expiresIn: "10s" }),
		] });
		for (let run = 1; run <= 2; run++) {
			const h = await shared.open({ mode });
			await h.start();
			await until(async () => {
				const { tasks, pendingWakes } = await shared.read();
				return pendingWakes.length === 1 && tasks[2].runCount === 1;
			}, "the last chance of a task is used and the text is sent");
			await h.refresh();
			await sleep(20);
			await h.stop();
			const { tasks, pendingWakes } = await shared.read();
			assert.deepEqual(tasks.map(({ runCount }) => runCount), [0, 0, 1, 1]);
			assert.equal(pendingWakes.length, 1);
		}
		const next = await shared.open();
		await next.start();
		await until(async () => {
			await next.events.agent_settled({}, next.context);
			return (await shared.read()).tasks.every(({ runCount, runOwner }) => runCount === 1 && !runOwner);
		}, "run once by the next session");
		await until(async () => {
			await next.events.agent_settled({}, next.context);
			return (await shared.read()).pendingWakes.length === 0;
		}, "all sent");
		assert.equal(next.turns().length, 3);
	});

	test(`${mode} mode catches up a command behind prompts that it cannot run`, async (t) => {
		const missed = (minutes, input) => makeTask({ type: "cron", schedule: "0 0 0 1 1 *", due: -minutes * 60_000, ...input });
		const prompts = [1, 2].map((minutes) => missed(minutes, { action: "prompt", prompt: "wait" }));
		const shared = await sharedState(t, { tasks: [...prompts, missed(3, { message: "behind" })].map((task) => {
			const at = new Date(task.nextRun);
			return { ...task, schedule: `${at.getSeconds()} ${at.getMinutes()} ${at.getHours()} * * *` };
		}) });
		const h = await shared.open({ mode, env: { PI_SCHEDULER_CATCHUP_MAX: "2" } });
		await h.start();
		await until(async () => (await shared.read()).tasks[2].runCount === 1, "caught up");
		await h.stop();
		assert.deepEqual((await shared.read()).tasks.map(({ runCount }) => runCount), [0, 0, 1]);
	});

	test(`${mode} mode does not run or move shared tasks`, async (t) => {
		const tasks = ["cwd", "global"].flatMap((scope) => [
			makeTask({ scope, message: `${scope} once`, due: -1000 }),
			makeTask({ scope, message: `${scope} interval`, type: "interval", schedule: "1s", due: -1000 }),
			cron({ scope, message: `${scope} cron` }),
		]);
		const shared = await sharedState(t, { tasks: [...tasks, makeTask({ message: "own once", due: -1000 }), cron({ message: "own cron" })] });
		const env = { PI_SCHEDULER_CATCHUP_MAX: "1" };
		const h = await shared.open({ mode, env });
		await h.start();
		await until(() => h.shown().length === 2, "the session's own tasks run");
		await h.refresh();
		await h.settle();
		const after = (await shared.read()).tasks;
		for (const [index, task] of tasks.entries()) {
			assert.equal(after[index].nextRun, task.nextRun);
			assert.equal(after[index].status, "pending");
			assert.equal(after[index].runCount, 0);
		}
		assert.deepEqual([...h.shown()].sort(), ["🔔 own cron", "🔔 own once"], "shared tasks do not use up the catch-up limit");
		assert.equal((await h.call("list_scheduled_tasks", {})).details.tasks.length, 8, "they are still listed");
	});
}

test("rpc mode runs shared tasks and delivers wakes", async (t) => {
	const shared = await sharedState(t, { tasks: [makeTask({ action: "prompt", prompt: "go", scope: "global", due: -1000 })] });
	const h = await shared.open({ mode: "rpc" });
	await h.start();
	await until(() => h.turns().length === 1, "wake sent");
});

// Timers run in real time, except the limits of a hold, which the test fires itself.
function limitTimer() {
	const armed = [];
	return {
		armed,
		expire: () => armed.pop().callback(),
		sandbox: {
			setTimeout(callback, delay) {
				if (!(delay > 2_000 && delay <= 3_000) && !(delay > 10_000 && delay <= 30_000)) return setTimeout(callback, delay);
				const handle = { callback, delay };
				armed.push(handle);
				return handle;
			},
			clearTimeout(handle) {
				if (armed.includes(handle)) armed.splice(armed.indexOf(handle), 1);
				else clearTimeout(handle);
			},
		},
	};
}

// Not claimed, so that the next session still has it if this one ends first.
function assertUnclaimed(task) {
	assert.equal(task.status, "pending");
	assert.equal(task.history, undefined);
	assert.ok(Date.parse(task.nextRun) < Date.now(), "it is due");
}

async function promptTask(t) {
	const shared = await sharedState(t);
	const limit = limitTimer();
	const h = await shared.open({ sandbox: limit.sandbox });
	await h.start();
	return {
		h, limit, shared,
		fire: async () => {
			await h.call("schedule_task", { action: "prompt", prompt: "wake", schedule: "0.01s" });
			await sleep(50);
		},
	};
}

test("a wake waits while Pi prepares the user's prompt, and is sent when that turn settles", async (t) => {
	const { h, fire, shared } = await promptTask(t);
	await h.events.input({ type: "input", text: "hello", source: "interactive" }, h.context);
	await fire();
	await h.events.agent_settled({}, h.context);
	await sleep(20);
	await h.refresh();
	assert.deepEqual(h.turns(), [], "starting a turn now makes Pi reject the user's text");
	assertUnclaimed((await shared.read()).tasks[0]);
	await h.events.agent_start({}, h.context);
	await h.events.agent_settled({}, h.context);
	await until(() => h.turns().length === 1, "sent after the user's turn");
});

test("an interrupted command's follow-up also waits while Pi prepares the user's prompt", async (t) => {
	const shared = await sharedState(t, { tasks: [interrupted()] });
	const h = await shared.open();
	await h.start();
	await h.events.input({ type: "input", text: "hello", source: "interactive" }, h.context);
	await sleep(20);
	await h.refresh();
	assert.deepEqual(h.turns(), []);
	assert.equal(disposition((await shared.read()).tasks[0]), "pending");
	await h.events.agent_start({}, h.context);
	await h.events.agent_settled({}, h.context);
	await until(() => h.turns().length === 1, "sent after the user's turn");
});

test("input that never starts a turn holds wakes only for a limited time", async (t) => {
	const { h, limit, fire } = await promptTask(t);
	await h.events.input({ type: "input", text: "handled elsewhere", source: "interactive" }, h.context);
	await fire();
	await h.refresh();
	await sleep(20);
	assert.deepEqual(h.turns(), []);
	limit.expire();
	await until(() => h.turns().length === 1, "sent after the limit");
});

test("input that Pi queues into a running turn does not hold wakes after it settles", async (t) => {
	const { h, fire } = await promptTask(t);
	h.context.isIdle = () => false;
	await h.events.input({ type: "input", text: "steer", source: "interactive", streamingBehavior: "steer" }, h.context);
	h.context.isIdle = () => true;
	await fire();
	await until(() => h.turns().length === 1, "wake sent");
});

test("a new session does not inherit the previous one's prompt hold", async (t) => {
	const { h, fire } = await promptTask(t);
	await h.events.input({ type: "input", text: "hello", source: "interactive" }, h.context);
	await h.stop("new");
	await h.start("new");
	await fire();
	await until(() => h.turns().length === 1, "wake sent");
});

test("only the last input's limit counts", async (t) => {
	const { h, limit } = await promptTask(t);
	for (let n = 0; n < 2; n++) await h.events.input({ type: "input", text: "hello", source: "interactive" }, h.context);
	assert.equal(limit.armed.length, 1, "an earlier limit would end the hold early");
	await h.events.agent_start({}, h.context);
	assert.equal(limit.armed.length, 0);
});

// Pi sends the prompt of its command line some time after session_start.
async function launched(t, sandbox = {}) {
	const saved = makeTask({ action: "prompt", prompt: "saved wake", type: "interval" });
	const overdue = makeTask({ action: "prompt", prompt: "overdue", due: -1000 });
	const shared = await sharedState(t, { tasks: [interrupted(), saved, overdue], pendingWakes: [savedWake(saved)] });
	const limit = limitTimer();
	const h = await shared.open({ sandbox: { ...limit.sandbox, ...sandbox } });
	// The first wake makes Pi busy.
	h.context.isIdle = () => h.turns().length === 0;
	await h.start("startup");
	await sleep(30);
	await h.refresh();
	await sleep(20);
	assert.deepEqual(h.turns(), [], "a turn now makes Pi reject the user's first prompt");
	assertUnclaimed((await shared.read()).tasks[2]);
	return { h, limit };
}

test("wakes pending at launch wait for the prompt of Pi's command line", async (t) => {
	const { h } = await launched(t);
	await h.events.input({ type: "input", text: "question", source: "interactive" }, h.context);
	await h.events.agent_start({}, h.context);
	await h.events.agent_settled({}, h.context);
	await until(() => h.turns().length === 1, "sent after the user's turn");
});

test("wakes pending at launch are sent after a short time when there is no prompt", async (t) => {
	const { h, limit } = await launched(t);
	const delays = () => limit.armed.map(({ delay }) => delay);
	assert.deepEqual(delays(), [], "no limit, since other extensions may still be starting");
	// Pi emits this once every extension has started.
	const ready = () => h.events.resources_discover({ type: "resources_discover", cwd: h.context.cwd, reason: "startup" }, h.context);
	await ready();
	assert.deepEqual(delays(), [3000]);
	limit.expire();
	await until(() => h.turns().length === 1, "sent after the limit");
	await ready();
	assert.deepEqual(delays(), [], "only once");
});

test("a launch that takes long does not let a wake go before the prompt of the command line", async (t) => {
	// Such as an extension that asks the user something while Pi starts.
	const { h, limit } = await launched(t);
	if (limit.armed.length > 0) limit.expire();
	await sleep(20);
	await h.refresh();
	await sleep(20);
	assert.deepEqual(h.turns(), []);
	// Nor does a turn that another extension starts in the meantime.
	await h.events.input({ type: "input", text: "from an extension", source: "extension" }, h.context);
	await h.events.agent_start({}, h.context);
	await h.events.agent_settled({}, h.context);
	await sleep(20);
	await h.refresh();
	await sleep(20);
	assert.deepEqual(h.turns(), []);
	await h.events.resources_discover({ type: "resources_discover", cwd: h.context.cwd, reason: "startup" }, h.context);
	assert.deepEqual(limit.armed.map(({ delay }) => delay), [3000]);
	limit.expire();
	await until(() => h.turns().length === 1, "sent after the launch");
});

test("the end of the launch does not shorten the hold of another extension's message", async (t) => {
	const { h, limit } = await launched(t);
	await h.events.input({ type: "input", text: "from an extension", source: "extension" }, h.context);
	await h.events.resources_discover({ type: "resources_discover", cwd: h.context.cwd, reason: "startup" }, h.context);
	assert.deepEqual(limit.armed.map(({ delay }) => delay), [30_000]);
});

const discover = (h, reason, context = h.context) => h.events.resources_discover({ type: "resources_discover", cwd: h.context.cwd, reason }, context);

test("a /reload during the launch keeps wakes waiting for the end of the launch", async (t) => {
	const { h, limit } = await launched(t);
	await h.stop("reload");
	await h.start("reload");
	await discover(h, "reload");
	// The turn of another extension's message ends no launch.
	await h.events.input({ type: "input", text: "from an extension", source: "extension" }, h.context);
	await h.events.agent_start({}, h.context);
	await h.events.agent_settled({}, h.context);
	await sleep(20);
	await h.refresh();
	await sleep(20);
	assert.deepEqual(h.turns(), []);
	await discover(h, "startup");
	assert.deepEqual(limit.armed.map(({ delay }) => delay), [3000]);
	limit.expire();
	await until(() => h.turns().length === 1, "sent after the launch");
});

test("a launch that ends in the middle of a /reload still leaves time for the prompt", async (t) => {
	const { h, limit } = await launched(t);
	await h.stop("reload");
	// Pi makes the context of the old instance unusable.
	await discover(h, "startup", { get sessionManager() { throw new Error("stale"); } });
	await h.start("reload");
	const [{ delay }] = limit.armed;
	assert.ok(delay > 2000 && delay <= 3000, String(delay));
	limit.expire();
	await until(() => h.turns().length === 1, "sent after the limit");
});

test("a launch that ends in the middle of a /reload does not shorten the hold of a message", async (t) => {
	const { h, limit } = await launched(t);
	await h.events.input({ type: "input", text: "from an extension", source: "extension" }, h.context);
	await h.stop("reload");
	await discover(h, "startup");
	await h.start("reload");
	const [{ delay }] = limit.armed;
	assert.ok(delay > 20_000 && delay <= 30_000, String(delay));
});

test("the end of a launch can reach the instance of a /reload before it starts", async (t) => {
	const shared = await sharedState(t, { tasks: [makeTask({ action: "prompt", prompt: "overdue", due: -1000 })] });
	const h = await shared.open();
	await h.start("startup");
	await h.stop("reload");
	const limit = limitTimer();
	const next = await shared.open({ sandbox: limit.sandbox });
	next.context.sessionManager = h.context.sessionManager;
	await discover(next, "startup");
	await next.start("reload");
	const [{ delay }] = limit.armed;
	assert.ok(delay > 2000 && delay <= 3000, String(delay));
});

// Pi makes every property of the context of a replaced instance throw.
const staleContext = new Proxy({}, { get() { throw new Error("stale"); } });

async function reloading(t, sandbox = {}) {
	const shared = await sharedState(t, { tasks: [makeTask({ action: "prompt", prompt: "overdue", due: -1000 })] });
	const limit = limitTimer();
	const open = async (context) => {
		const h = await shared.open({ sandbox: { ...limit.sandbox, ...sandbox } });
		if (context) h.context.sessionManager = context.sessionManager;
		return h;
	};
	const held = async (h) => {
		await sleep(30);
		await h.refresh();
		await sleep(20);
		assert.deepEqual(h.turns(), [], "a turn now makes Pi reject the user's text");
		assertUnclaimed((await shared.read()).tasks[0]);
	};
	return { limit, open, held };
}

test("a prompt that Pi sends in the middle of a /reload holds the wakes of the next instance", async (t) => {
	for (const early of [true, false]) await t.test(early ? "through the next instance" : "through the replaced one", async (t) => {
		const { limit, open, held } = await reloading(t);
		const old = await open();
		await old.start("startup");
		await old.stop("reload");
		const next = await open(old.context);
		const [h, context] = early ? [next, next.context] : [old, staleContext];
		const before = limit.armed.length;
		await discover(h, "startup", context);
		await h.events.input({ type: "input", text: "question", source: "interactive" }, context);
		assert.equal(limit.armed.length, before, "the next instance sets the timer");
		await next.start("reload");
		await held(next);
		assert.ok(limit.armed.at(-1).delay > 20_000);
		await next.events.agent_start({}, next.context);
		await next.events.agent_settled({}, next.context);
		await until(() => next.turns().length === 1, "sent after the user's turn");
	});
});

test("a turn that starts in the middle of a /reload ends the hold of its prompt", async (t) => {
	const { limit, open } = await reloading(t);
	const old = await open();
	await old.start("startup");
	await discover(old, "startup");
	await old.events.input({ type: "input", text: "question", source: "interactive" }, old.context);
	await old.stop("reload");
	await old.events.agent_start({}, staleContext);
	const next = await open(old.context);
	const before = limit.armed.length;
	await next.start("reload");
	assert.equal(limit.armed.length, before, "nothing left to hold");
	await until(() => next.turns().length === 1, "wake sent");
});

test("a /reload before Pi has started the scheduler keeps wakes waiting for the end of the launch", async (t) => {
	const { limit, open, held } = await reloading(t);
	const old = await open();
	await old.stop("reload");
	const next = await open(old.context);
	await next.start("reload");
	await discover(next, "reload");
	await held(next);
	// Pi goes on with the launch, first in the replaced instance.
	await old.events.session_start({ type: "session_start", reason: "startup" }, staleContext);
	await old.events.input({ type: "input", text: "from an extension", source: "extension" }, staleContext);
	await old.events.agent_start({}, staleContext);
	await held(next);
	await discover(next, "startup");
	assert.equal(limit.armed.at(-1).delay, 3000);
	limit.expire();
	await until(() => next.turns().length === 1, "sent after the launch");
});

test("a /reload in a session that did not begin with a launch does not hold wakes", async (t) => {
	for (const reason of ["new", "resume", "fork"]) await t.test(reason, async (t) => {
		const { limit, open } = await reloading(t);
		const old = await open();
		old.context.isIdle = () => false;
		await old.start(reason);
		await old.stop("reload");
		const next = await open(old.context);
		next.context.isIdle = () => true;
		await next.start("reload");
		await until(() => next.turns().length === 1, "wake sent");
		assert.equal(limit.armed.length, 0);
	});
});

test("an instance that a /reload ends before Pi starts it stays ended", async (t) => {
	const { limit, open, held } = await reloading(t);
	const old = await open();
	await old.stop("reload");
	// Pi goes on with the launch while other extensions still shut down, so the
	// context of this instance does not throw yet.
	await old.start("startup");
	await sleep(50);
	const next = await open(old.context);
	await next.start("reload");
	await held(next);
	assert.deepEqual(old.turns(), []);
	assert.equal(old.refreshing(), false);
	await discover(next, "startup");
	limit.expire();
	await until(() => next.turns().length === 1, "sent by the instance that is running");
});

test("a message sent before Pi starts the scheduler holds its wakes", async (t) => {
	for (const reason of ["startup", "new"]) await t.test(reason, async (t) => {
		const { limit, open, held } = await reloading(t);
		const h = await open();
		await h.events.input({ type: "input", text: "from an extension", source: "extension" }, h.context);
		await h.start(reason);
		await discover(h, "startup");
		await held(h);
		assert.ok(limit.armed.at(-1).delay > 20_000);
		await h.events.agent_start({}, h.context);
		await h.events.agent_settled({}, h.context);
		await until(() => h.turns().length === 1, "sent after that turn");
	});
});

test("no event reaches the user as an error in an instance that Pi replaced before it started", async (t) => {
	const { open } = await reloading(t);
	for (const first of ["session_start", "resources_discover", "input", "agent_start"]) {
		const h = await open();
		const names = Object.keys(h.events).filter((name) => name !== "session_shutdown" && name !== first);
		for (const name of [first, ...names]) {
			await h.events[name]({ type: name, reason: "startup", source: "interactive", text: "hi", message: { role: "user", content: "hi" } }, staleContext);
		}
	}
	const h = await open();
	await h.start("resume");
	await until(() => h.turns().length === 1, "nothing of them is left");
});

test("a message queued into a turn before the scheduler starts holds nothing", async (t) => {
	const { limit, open } = await reloading(t);
	const h = await open();
	h.context.isIdle = () => false;
	await h.events.input({ type: "input", text: "steer", source: "interactive", streamingBehavior: "steer" }, h.context);
	h.context.isIdle = () => true;
	await h.start("new");
	await until(() => h.turns().length === 1, "wake sent");
	assert.equal(limit.armed.length, 0);
});

test("a task that starts a turn is not used up by a session that ends during its launch", async (t) => {
	for (const reason of ["new", "quit", "reload"]) for (const extra of [{ action: "prompt", prompt: "overdue" }, { action: "message", message: "overdue", triggerTurn: true }]) {
		await t.test(`${reason}, ${extra.action}`, async (t) => {
			const shared = await sharedState(t, { tasks: [makeTask({ ...extra, due: -1000 })] });
			const old = await shared.open();
			await old.start("startup");
			await discover(old, "startup");
			await sleep(30);
			await old.refresh();
			await old.stop(reason);
			await sleep(30);
			const [task] = (await shared.read()).tasks;
			assertUnclaimed(task);
			assert.equal(task.lastError, undefined);
			assert.deepEqual([...globalThis[Symbol.for("pi-scheduler.liveAttempts")].values()].filter(({ stateFile }) => stateFile === shared.file), []);
			const next = await shared.open();
			await next.start("resume");
			await until(() => next.turns().length === 1, "sent by the next session");
			assert.deepEqual(old.turns(), []);
			await until(async () => (await shared.read()).tasks[0].history?.length === 1, "run recorded");
		});
	}
});

test("a task that waits runs when the limit of the launch has passed", async (t) => {
	let ahead = 0;
	const { open, held } = await reloading(t, { performance: { now: () => performance.now() + ahead } });
	const old = await open();
	await old.start("startup");
	await old.stop("reload");
	const next = await open(old.context);
	await next.start("reload");
	await held(next);
	ahead = 6 * 60_000;
	await next.refresh();
	await until(() => next.turns().length === 1, "sent after the limit");
});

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

test("a task whose deadline is near runs in time although its turn has to wait", async (t) => {
	for (const type of ["once", "interval"]) await t.test(type, async (t) => {
		const task = makeTask({ action: "prompt", prompt: "overdue", type, due: -1000 });
		task.expiresAt = new Date(Date.now() + 400).toISOString();
		const shared = await sharedState(t, { tasks: [task] });
		const h = await shared.open({ sandbox: limitTimer().sandbox });
		await h.events.input({ type: "input", text: "question", source: "interactive" }, h.context);
		await h.start("resume");
		await sleep(600);
		assert.deepEqual(h.turns(), []);
		await h.events.agent_start({}, h.context);
		await h.events.agent_settled({}, h.context);
		await until(() => h.turns().length === 1, "sent although the deadline has passed");
	});
});

test("a task that waits runs once its deadline comes near", async (t) => {
	let ahead = 0;
	const task = makeTask({ action: "prompt", prompt: "overdue", due: -1000 });
	task.expiresAt = new Date(Date.now() + 60_000).toISOString();
	const shared = await sharedState(t, { tasks: [task] });
	const h = await shared.open({ sandbox: { Date: clock(() => ahead) } });
	await h.start("startup");
	await sleep(30);
	await h.refresh();
	await sleep(30);
	assertUnclaimed((await shared.read()).tasks[0]);
	ahead = 50_000;
	await h.refresh();
	await until(async () => disposition((await shared.read()).tasks[0]) === "pending", "claimed, and its wake waits");
	assert.deepEqual(h.turns(), []);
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

test("a task that another Pi runs in the meantime is not run again after the wait", async (t) => {
	const shared = await sharedState(t, { tasks: [makeTask({ action: "prompt", prompt: "overdue", scope: "global", due: -1000 })] });
	const limit = limitTimer();
	const h = await shared.open({ sandbox: limit.sandbox });
	await h.start("startup");
	await sleep(30);
	await shared.store.transact((tasks) => {
		core.markScheduledTaskRunning(tasks, tasks[0].id, new Date(), { runOwner: { pid: process.pid, attemptId: "other", sessionFile: "/other.jsonl" } });
		core.markScheduledTaskCompleted(tasks, tasks[0].id, new Date(), { attemptId: "other", wakeDisposition: "delivered" });
	});
	await discover(h, "startup");
	limit.expire();
	await sleep(50);
	await h.refresh();
	await sleep(50);
	assert.deepEqual(h.turns(), []);
	assert.equal((await shared.read()).tasks[0].history.length, 1);
});

test("other tasks run during the launch", async (t) => {
	const shared = await sharedState(t, { tasks: [makeTask({ action: "message", message: "note", triggerTurn: false, due: -1000 })] });
	const h = await shared.open();
	await h.start("startup");
	await until(async () => (await shared.read()).tasks[0].status === "fired", "message shown");
});

test("a message before the scheduler starts does not hide the launch from a /reload", async (t) => {
	const { open, held } = await reloading(t);
	const old = await open();
	await old.events.input({ type: "input", text: "from an extension", source: "extension" }, old.context);
	await old.events.agent_start({}, old.context);
	await old.stop("reload");
	const next = await open(old.context);
	await next.start("reload");
	await held(next);
});

test("only a /reload passes the hold of a prompt on", async (t) => {
	const { limit, open } = await reloading(t);
	const old = await open();
	await old.start("resume");
	await old.events.input({ type: "input", text: "question", source: "interactive" }, old.context);
	await old.stop("fork");
	const next = await open(old.context);
	await next.start("fork");
	await until(() => next.turns().length === 1, "wake sent");
	assert.equal(limit.armed.length, 0);
});

test("a change of the clock does not end or extend the hold of a prompt", async (t) => {
	let ahead = 0;
	const { limit, open, held } = await reloading(t, { Date: class extends Date { constructor(...args) { super(...(args.length ? args : [Date.now() + ahead])); } static now() { return Date.now() + ahead; } } });
	const old = await open();
	await old.start("resume");
	await old.events.input({ type: "input", text: "question", source: "interactive" }, old.context);
	ahead = 60_000;
	await held(old);
	await old.stop("reload");
	ahead = -3_600_000;
	const next = await open(old.context);
	await next.start("reload");
	const { delay } = limit.armed.at(-1);
	assert.ok(delay > 20_000 && delay <= 30_000, String(delay));
});

test("a second /reload after the launch does not hold wakes again", async (t) => {
	const { limit, open } = await reloading(t);
	const first = await open();
	await first.start("startup");
	await discover(first, "startup");
	await first.events.agent_start({}, first.context);
	await first.stop("reload");
	const second = await open(first.context);
	await second.stop("reload");
	const third = await open(first.context);
	const before = limit.armed.length;
	await third.start("reload");
	assert.equal(limit.armed.length, before);
	await until(() => third.turns().length === 1, "wake sent");
});

test("a launch that never ends after a /reload does not hold wakes forever", async (t) => {
	let ahead = 0;
	const { h } = await launched(t, { performance: { now: () => performance.now() + ahead } });
	await h.stop("reload");
	await h.start("reload");
	await h.refresh();
	await sleep(20);
	assert.deepEqual(h.turns(), []);
	ahead = 6 * 60_000;
	await h.refresh();
	await until(() => h.turns().length === 1, "sent after the limit");
});

test("the user's text for the turn of an extension's message does not end the launch", async (t) => {
	const { h } = await launched(t);
	h.context.isIdle = () => false;
	await h.events.input({ type: "input", text: "steer", source: "interactive", streamingBehavior: "steer" }, h.context);
	h.context.isIdle = () => true;
	await h.events.agent_settled({}, h.context);
	await sleep(20);
	await h.refresh();
	await sleep(20);
	assert.deepEqual(h.turns(), []);
});

test("the end of the launch does not shorten the hold of a prompt, and holds nothing without a launch", async (t) => {
	const { h, limit } = await launched(t);
	const delays = () => limit.armed.map(({ delay }) => delay);
	const ready = (reason) => h.events.resources_discover({ type: "resources_discover", cwd: h.context.cwd, reason }, h.context);
	await h.events.input({ type: "input", text: "question", source: "interactive" }, h.context);
	await ready("startup");
	assert.deepEqual(delays(), [30_000]);
	await h.events.agent_start({}, h.context);
	await h.stop("reload");
	await h.start("reload");
	await ready("reload");
	assert.deepEqual(delays(), []);
});

test("/reload keeps holding wakes for the prompt that Pi is still preparing", async (t) => {
	const { h, shared } = await promptTask(t);
	await h.events.input({ type: "input", text: "hello", source: "interactive" }, h.context);
	await h.stop("reload");
	const next = await shared.open();
	// Pi keeps the session, so both instances see the same session manager.
	next.context.sessionManager = h.context.sessionManager;
	await next.start("reload");
	await next.call("schedule_task", { action: "prompt", prompt: "wake", schedule: "0.01s" });
	await sleep(50);
	await next.events.agent_settled({}, next.context);
	await sleep(20);
	await next.refresh();
	assert.deepEqual(next.turns(), [], "starting a turn now makes Pi reject the user's text");
	await next.events.agent_start({}, next.context);
	await next.events.agent_settled({}, next.context);
	await until(() => next.turns().length === 1, "sent after the user's turn");
});

test("the hold that /reload keeps ends when the first one would have, and is kept only once", async (t) => {
	const { h, shared } = await promptTask(t);
	const reloaded = async (from, { idle = true } = {}) => {
		await from.stop("reload");
		const limit = limitTimer();
		const next = await shared.open({ sandbox: limit.sandbox });
		next.context.sessionManager = h.context.sessionManager;
		next.context.isIdle = () => idle;
		await next.start("reload");
		return { next, delays: limit.armed.map(({ delay }) => delay) };
	};
	await h.events.input({ type: "input", text: "hello", source: "interactive" }, h.context);
	await sleep(50);
	const second = await reloaded(h);
	assert.equal(second.delays.length, 1);
	assert.ok(second.delays[0] > 20_000 && second.delays[0] < 29_990, String(second.delays[0]));
	await second.next.events.agent_start({}, second.next.context);
	const third = await reloaded(second.next);
	assert.deepEqual(third.delays, [], "nothing left to hold");
	await third.next.events.input({ type: "input", text: "hello", source: "interactive" }, third.next.context);
	assert.deepEqual((await reloaded(third.next, { idle: false })).delays, [], "its turn already started");
});
