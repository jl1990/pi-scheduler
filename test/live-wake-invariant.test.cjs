const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { until } = require("./helpers/runtime-harness.cjs");
const { startLivePi } = require("./helpers/live-pi-session.cjs");

// These tests drive a real Pi session through real busy turns, aborts and
// Alt+Up. agent.prompt records the messages and, for the first turn, blocks
// until the test releases it; then Pi's own agent loop runs, because the
// scheduler relies on its events. startLivePi blocks the model request, so no
// provider is contacted.
const live = process.env.PI_SCHEDULER_LIVE_TESTS === "1";
const opts = live ? {} : { skip: "set PI_SCHEDULER_LIVE_TESTS=1 to run installed-Pi wake invariant tests" };

const MARKER = "scheduler-invariant-marker";
const USER_DRAFT = "User draft typed during the busy turn";
const RETRY_FIXTURE = path.join(__dirname, "fixtures/retry-after-settle.ts");

const PAYLOADS = {
	shell: { command: `printf ${MARKER}`, wakeOn: "always", followUpPrompt: "Review the scheduled output." },
	prompt: { prompt: `Review ${MARKER}.` },
	message: { message: `Review ${MARKER}.`, triggerTurn: true },
};

function textOf(message) {
	if (typeof message === "string") return message;
	if (typeof message?.content === "string") return message.content;
	return (message?.content ?? []).map((part) => part.text ?? "").join("");
}

function readTask(pi, id) {
	return JSON.parse(fs.readFileSync(pi.stateFile, "utf8")).tasks.find((task) => task.id === id);
}

async function interactiveUi(pi) {
	const { InteractiveMode } = await import(pathToFileURL(path.join(
		pi.codingAgent, "dist/modes/interactive/interactive-mode.js",
	)));
	const ui = Object.assign(Object.create(InteractiveMode.prototype), {
		editorText: "",
		compactionQueuedMessages: [],
		updatePendingMessagesDisplay() {},
		showStatus() {},
	});
	ui.editor = { getText: () => ui.editorText, setText: (text) => { ui.editorText = text; } };
	Object.defineProperty(ui, "session", { value: pi.session });
	return ui;
}

// Real busy turn: the first run blocks until release().
function holdFirstTurn(t, session) {
	const runs = [];
	let release = () => {};
	const blocked = new Promise((resolve) => { release = resolve; });
	const prompt = session.agent.prompt.bind(session.agent);
	t.mock.method(session.agent, "prompt", async (messages) => {
		runs.push(messages.map(textOf));
		if (runs.length === 1) await blocked;
		return prompt(messages);
	});
	const userSends = [];
	t.mock.method(session, "sendUserMessage", async (...args) => { userSends.push(args); });
	return { runs, userSends, release: () => release() };
}

function assertNothingQueuedFromScheduler(session) {
	const queued = [
		...session.getSteeringMessages(),
		...session.getFollowUpMessages(),
		...session.agent.peekQueuedMessages().map(textOf),
	];
	assert.deepEqual(queued.filter((text) => text.includes(MARKER)), [], "scheduler text must never enter Pi's queues");
}

async function fireWakeDuringBusyTurn(t, pi, action) {
	const session = pi.session;
	const turn = holdFirstTurn(t, session);
	const busyRun = session.sendCustomMessage(
		{ customType: "test-busy-turn", content: "busy turn", display: true },
		{ triggerTurn: true },
	);
	await until(() => !session.isIdle, "busy turn started");
	await session.followUp(USER_DRAFT);
	const scheduled = await pi.tool("schedule_task").execute(`invariant-${action}`, {
		action, scope: "cwd", schedule: "0.05s", ...PAYLOADS[action],
	}, undefined, undefined);
	const id = scheduled.details.task.id;
	await until(() => readTask(pi, id)?.history?.length === 1, `${action} fired`);
	// Give any (wrong) immediate dispatch time to reach Pi's queues.
	await new Promise((resolve) => setTimeout(resolve, 150));

	assert.equal(session.isIdle, false, "the turn is still running");
	assertNothingQueuedFromScheduler(session);
	assert.deepEqual(session.getFollowUpMessages(), [USER_DRAFT]);
	assert.equal(readTask(pi, id).history[0].wakeDisposition, "pending");
	return { id, busyRun, ...turn };
}

function schedulerMessagesSent(runs) {
	return runs.flat().filter((text) => text.includes(MARKER));
}

for (const interruption of ["abort", "alt-up"]) {
	for (const action of Object.keys(PAYLOADS)) {
		test(`real Pi: ${action} wake fired during a busy turn survives ${interruption} and is delivered once`, opts, async (t) => {
			const pi = await startLivePi();
			let release = () => {};
			try {
				const ui = await interactiveUi(pi);
				const fired = await fireWakeDuringBusyTurn(t, pi, action);
				release = fired.release;

				if (interruption === "abort") {
					// Pi's Esc handler; another extension calling ctx.abort() does the same.
					ui.restoreQueuedMessagesToEditor({ abort: true });
				} else {
					ui.handleDequeue();
				}
				assert.equal(ui.editorText, USER_DRAFT, `${interruption} must put only the user's draft in the editor`);
				assertNothingQueuedFromScheduler(pi.session);

				release();
				await fired.busyRun;
				await until(() => readTask(pi, fired.id).history[0].wakeDisposition === "delivered", "held wake delivered");
				await until(() => pi.session.isIdle, "wake turn finished");

				assert.equal(schedulerMessagesSent(fired.runs).length, 1, "the wake reaches the model exactly once");
				assert.ok(fired.runs.at(-1).some((text) => text.includes(MARKER)), "the wake starts its own turn");
				assert.equal(ui.editorText, USER_DRAFT);
				assert.deepEqual(fired.userSends, [], "wakes are never sent as user input");
			} finally {
				release();
				await pi.close();
			}
		});
	}
}

test("real Pi: a wake is not lost when another extension awaits and retries after an aborted turn settles", opts, async (t) => {
	const pi = await startLivePi({ extraExtensions: [RETRY_FIXTURE] });
	let release = () => {};
	try {
		const ui = await interactiveUi(pi);
		const fired = await fireWakeDuringBusyTurn(t, pi, "shell");
		release = fired.release;

		globalThis.__schedulerTestRetry = { delayMs: 50, content: "retry turn" };
		ui.restoreQueuedMessagesToEditor({ abort: true });
		release();
		await fired.busyRun;

		await until(() => fired.runs.flat().includes("retry turn"), "other extension retried");
		await until(() => readTask(pi, fired.id).history[0].wakeDisposition === "delivered", "held wake delivered");
		await until(() => pi.session.isIdle, "all turns finished");

		assert.equal(schedulerMessagesSent(fired.runs).length, 1, "the wake reaches the model exactly once");
		assert.equal(fired.runs.flat().filter((text) => text === "retry turn").length, 1);
		assertNothingQueuedFromScheduler(pi.session);
		assert.equal(ui.editorText, USER_DRAFT);
		assert.deepEqual(fired.userSends, []);
	} finally {
		globalThis.__schedulerTestRetry = undefined;
		release();
		await pi.close();
	}
});
