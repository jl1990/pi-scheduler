"use strict";

const test = require("node:test");
const { setTimeout: sleep } = require("node:timers/promises");
const assert = require("node:assert/strict");
const { until } = require("./helpers/runtime-harness.cjs");
const { clock, sharedState } = require("./helpers/shared-state.cjs");
const { disposition, interrupted, assertUnclaimed, promptTask, launched, reloading } = require("./helpers/prompt-holds.cjs");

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
