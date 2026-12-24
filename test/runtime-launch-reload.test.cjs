"use strict";

const test = require("node:test");
const { setTimeout: sleep } = require("node:timers/promises");
const assert = require("node:assert/strict");
const { until } = require("./helpers/runtime-harness.cjs");
const { makeTask, sharedState } = require("./helpers/shared-state.cjs");
const { limitTimer, assertUnclaimed, promptTask, launched, discover, reloading } = require("./helpers/prompt-holds.cjs");

// Pi makes every property of the context of a replaced instance throw.
const staleContext = new Proxy({}, { get() { throw new Error("stale"); } });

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
