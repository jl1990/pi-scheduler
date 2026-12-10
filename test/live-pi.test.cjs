const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { until } = require("./helpers/runtime-harness.cjs");
const { startLivePi } = require("./helpers/live-pi-session.cjs");

const live = process.env.PI_SCHEDULER_LIVE_TESTS === "1";
const opts = live ? {} : { skip: "set PI_SCHEDULER_LIVE_TESTS=1 to run installed-Pi smoke tests" };
const queueOpts = process.env.PI_SCHEDULER_QUEUE_TEST === "1" ? opts : {
	skip: "set PI_SCHEDULER_QUEUE_TEST=1 to test Alt+Up against a Pi build with the queue fix",
};

test("Alt+Up restores the pending user message without consuming a scheduled shell result", queueOpts, async (t) => {
	const pi = await startLivePi();
	try {
		const { InteractiveMode } = await import(pathToFileURL(path.join(
			pi.codingAgent, "dist/modes/interactive/interactive-mode.js",
		)));
		// Hold the session in the streaming state without calling a model. The
		// scheduler, Pi's queues, and the Alt+Up action handler are real.
		let busy = true;
		t.mock.getter(pi.session, "isStreaming", () => busy);
		t.mock.getter(pi.session, "isIdle", () => !busy);
		const origSendUserMessage = pi.session.sendUserMessage.bind(pi.session);
		const origSendCustomMessage = pi.session.sendCustomMessage.bind(pi.session);
		const delivered = [];
		t.mock.method(pi.session, "sendUserMessage", async (text, options) => {
			if (!busy) {
				delivered.push({ text, options });
				return;
			}
			return origSendUserMessage(text, options);
		});
		t.mock.method(pi.session, "sendCustomMessage", async (message, options) => {
			if (!busy && options?.triggerTurn) {
				delivered.push({ text: message.content, options });
				return;
			}
			return origSendCustomMessage(message, options);
		});
		const typed = "Only this draft should be editable";
		await pi.session.followUp(typed);
		const scheduled = await pi.tool("schedule_task").execute("queue-test", {
			action: "shell", scope: "cwd", schedule: "0.05s", command: "printf scheduled-stdout", wakeOn: "always",
			followUpPrompt: "Inspect the scheduled output.",
		}, undefined, undefined);
		const id = scheduled.details.task.id;
		await until(() => JSON.parse(fs.readFileSync(pi.stateFile, "utf8")).tasks
			.find((task) => task.id === id)?.history?.length === 1, "shell attempt completed");
		await new Promise((resolve) => setTimeout(resolve, 100));

		let editorText = "";
		const ui = Object.assign(Object.create(InteractiveMode.prototype), {
			compactionQueuedMessages: [],
			editor: { getText: () => editorText, setText: (text) => { editorText = text; } },
			updatePendingMessagesDisplay() {},
			showStatus() {},
		});
		Object.defineProperty(ui, "session", { value: pi.session });
		ui.handleDequeue();

		assert.equal(editorText, typed);
		assert.equal(pi.session.pendingMessageCount, 0);
		assert.equal(pi.session.agent.peekQueuedMessages().length, 0, "the shell wake stays out of Pi's queue while busy");
		assert.equal(
			JSON.parse(fs.readFileSync(pi.stateFile, "utf8")).tasks.find((task) => task.id === id).history[0].wakeDisposition,
			"pending",
		);

		busy = false;
		await pi.session.extensionRunner.emit({ type: "agent_settled", aborted: false });
		await until(() => JSON.parse(fs.readFileSync(pi.stateFile, "utf8")).tasks
			.find((task) => task.id === id)?.history?.[0]?.wakeDisposition === "delivered", "held shell wake delivered");
		assert.equal(delivered.length, 1);
		assert.match(delivered[0].text, /scheduled-stdout/);
		assert.match(delivered[0].text, /Inspect the scheduled output\./);
	} finally {
		await pi.close();
	}
});

test("installed Pi holds the owner's interrupted shell follow-up until idle", opts, async (t) => {
	const core = require("../extensions/scheduler/scheduler-core.cjs");
	let busy = true;
	const delivered = [];
	const pi = await startLivePi({
		persistent: true,
		beforeBind({ session, stateFile, cwd }) {
			const sessionFile = session.sessionManager.getSessionFile();
			assert.ok(sessionFile);
			// Exercise busy startup -> idle settlement without contacting a model provider.
			t.mock.getter(session, "isStreaming", () => busy);
			t.mock.getter(session, "isIdle", () => !busy);
			const origSendUserMessage = session.sendUserMessage.bind(session);
			const origSendCustomMessage = session.sendCustomMessage.bind(session);
			t.mock.method(session, "sendUserMessage", async (text, options) => {
				if (!busy) {
					delivered.push({ text, options });
					return;
				}
				return origSendUserMessage(text, options);
			});
			t.mock.method(session, "sendCustomMessage", async (message, options) => {
				if (!busy && options?.triggerTurn) {
					delivered.push({ text: message.content, options });
					return;
				}
				return origSendCustomMessage(message, options);
			});
			const task = core.createScheduledTask({
				action: "shell", type: "once", schedule: "1h", scope: "global", cwd,
				command: "exit 3", wakeOn: "failure", failurePrompt: "Handle the interrupted watch.",
			});
			core.markScheduledTaskRunning([task], task.id, new Date(), {
				runOwner: { pid: 2147483647, sessionFile, attemptId: task.id },
			});
			fs.writeFileSync(stateFile, JSON.stringify({ version: 1, tasks: [task] }));
		},
	});
	try {
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.equal(pi.session.agent.peekQueuedMessages().length, 0);
		let [task] = JSON.parse(fs.readFileSync(pi.stateFile, "utf8")).tasks;
		assert.equal(task.history[0].wakeDisposition, "pending");

		busy = false;
		await pi.session.extensionRunner.emit({ type: "agent_settled", aborted: false });
		await until(() => JSON.parse(fs.readFileSync(pi.stateFile, "utf8")).tasks[0]?.history?.[0]?.wakeDisposition === "delivered", "interrupted follow-up delivered");
		assert.equal(delivered.length, 1);
		assert.match(delivered[0].text, /interrupted[\s\S]*Handle the interrupted watch\./);
		[task] = JSON.parse(fs.readFileSync(pi.stateFile, "utf8")).tasks;
		assert.equal(task.history[0].wakeDisposition, "delivered");
		assert.equal(task.runCount, 1);
	} finally {
		await pi.close();
	}
});

test("installed Pi persists a passive interruption notice in the owner's session file", opts, async () => {
	const core = require("../extensions/scheduler/scheduler-core.cjs");
	const pi = await startLivePi({
		persistent: true,
		beforeBind({ session, stateFile, cwd }) {
			const sessionFile = session.sessionManager.getSessionFile();
			// Pi does not flush a new transcript until it has a conversation.
			session.sessionManager.appendMessage({ role: "user", content: "Set a reminder", timestamp: Date.now() });
			const task = core.createScheduledTask({
				action: "shell", type: "once", schedule: "1h", scope: "global", cwd,
				command: "exit 3", wakeOn: "never",
			});
			core.markScheduledTaskRunning([task], task.id, new Date(), {
				runOwner: { pid: 2147483647, sessionFile, attemptId: task.id },
			});
			fs.writeFileSync(stateFile, JSON.stringify({ version: 1, tasks: [task] }));
		},
	});
	try {
		const sessionFile = pi.session.sessionManager.getSessionFile();
		const entries = fs.readFileSync(sessionFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
		const notices = entries.filter(entry => entry.type === "custom_message" && entry.customType === "scheduled-task");
		assert.equal(notices.length, 1);
		assert.equal(notices[0].display, true);
		assert.match(notices[0].content, /interrupted[\s\S]*not retried/);
		assert.equal(pi.session.agent.peekQueuedMessages().length, 0);
		const [task] = JSON.parse(fs.readFileSync(pi.stateFile, "utf8")).tasks;
		assert.equal(task.history[0].wakeDisposition, "notified");
	} finally {
		await pi.close();
	}
});

test("installed Pi loads scheduler and validates the combined tool schema", opts, async () => {
	const pi = await startLivePi();
	try {
		const names = pi.tools.map((tool) => tool.name);
		for (const name of ["cancel_scheduled_task", "list_scheduled_tasks", "manage_scheduled_task", "schedule_task"]) assert.ok(names.includes(name), `${name} is registered by Pi`);
		const manage = pi.tool("manage_scheduled_task");
		assert.ok(manage.parameters.properties.backoff, "backoff is in Pi's registered schema");
		assert.ok(manage.parameters.properties.expiresIn, "expiresIn is in Pi's registered schema");
		assert.equal(pi.valid(manage.parameters, { action: "update", id: "task_x", backoff: null, expiresIn: null }), true);
		assert.equal(pi.valid(manage.parameters, { action: "update", id: "task_x", wakeOn: "sometimes" }), false);
		assert.equal(pi.valid(manage.parameters, { action: "update", id: "task_x", timeoutMs: 999 }), false);

		const schedule = pi.tool("schedule_task");
		const created = await schedule.execute("schema", {
			action: "notify", type: "interval", schedule: "1h", scope: "cwd", message: "schema probe",
			backoff: { factor: 2, maxInterval: "5h" }, expiresIn: "2h",
		}, undefined, undefined);
		assert.match(created.content[0].text, /Scheduled notify\/interval task/);
		const id = created.details.task.id;
		const updated = await manage.execute("clear-null", { action: "update", id, backoff: null, expiresIn: null }, undefined, undefined);
		assert.match(updated.content[0].text, /update scheduled task/);
		assert.equal(updated.details.task.backoff, undefined);
		assert.equal(updated.details.task.expiresAt, undefined);
	} finally {
		await pi.close();
	}
});

test("installed Pi cancels a real running shell command without publishing its result", opts, async () => {
	const pi = await startLivePi();
	let pid;
	try {
		const marker = path.join(pi.cwd, "running.pid");
		const created = await pi.tool("schedule_task").execute("start", {
			action: "shell", type: "once", scope: "cwd", schedule: "0.03s", timeoutMs: 20000,
			command: 'printf "%s\\n" "$$" > running.pid; exec sleep 15',
			wakeOn: "always", failurePrompt: "Must not run on cancellation", cwd: pi.cwd,
		}, undefined, undefined);
		const id = created.details.task.id;
		await until(() => fs.existsSync(marker) && /^\d+$/.test(fs.readFileSync(marker, "utf8").trim()), "real command started");
		pid = Number(fs.readFileSync(marker, "utf8"));
		process.kill(pid, 0);
		await pi.tool("cancel_scheduled_task").execute("cancel", { id }, undefined, undefined);
		await until(() => JSON.parse(fs.readFileSync(pi.stateFile, "utf8")).tasks[0]?.history?.length, "cancelled shell settled");
		assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
		const [task] = JSON.parse(fs.readFileSync(pi.stateFile, "utf8")).tasks;
		assert.equal(task.status, "cancelled");
		assert.equal(task.history[0].outcome.status, "cancelled");
		assert.equal(task.history[0].outcome.killed, true);
		assert.equal(pi.session.agent.peekQueuedMessages().length, 0);
		assert.ok(pi.session.sessionManager.getEntries().every(entry => !/finished with exit code/.test(String(entry.content ?? ""))));
	} finally {
		if (pid) try { process.kill(pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
		await pi.close();
	}
});

test("installed Pi executes scheduled shell stdout/stderr and reports timeout", opts, async () => {
	const pi = await startLivePi();
	try {
		const schedule = pi.tool("schedule_task");
		const scheduled = await schedule.execute("shell", {
			action: "shell", type: "once", schedule: "1s", scope: "cwd",
			command: "printf live-stdout; printf live-stderr >&2", cwd: pi.cwd,
		}, undefined, undefined);
		const id = scheduled.details.task.id;
		const deadline = Date.now() + 2500;
		let persisted;
		do {
			persisted = JSON.parse(require("node:fs").readFileSync(pi.stateFile, "utf8")).tasks.find((entry) => entry.id === id);
			if (persisted?.history?.length) break;
			await new Promise((resolve) => setTimeout(resolve, 25));
		} while (Date.now() < deadline);
		const listed = await pi.tool("list_scheduled_tasks").execute("list", { id, includeAll: true, includeHistory: true }, undefined, undefined);
		const task = listed.details.tasks[0];
		assert.equal(task.id, id);
		assert.ok(persisted?.history?.length, "Pi scheduler persisted a run history entry");
		const shellResult = persisted.result;
		assert.equal(shellResult.stdout, "live-stdout");
		assert.equal(shellResult.stderr, "live-stderr");
		assert.equal(shellResult.code, 0);

		const timeoutScheduled = await schedule.execute("timeout", {
			action: "shell", type: "once", schedule: "1s", scope: "cwd", command: "sleep 2",
			timeoutMs: 1000, wakeOn: "never", cwd: pi.cwd,
		}, undefined, undefined);
		const timeoutId = timeoutScheduled.details.task.id;
		const timeoutDeadline = Date.now() + 6000;
		let timeoutPersisted;
		do {
			timeoutPersisted = JSON.parse(require("node:fs").readFileSync(pi.stateFile, "utf8")).tasks.find((entry) => entry.id === timeoutId);
			if (timeoutPersisted?.history?.length) break;
			await new Promise((resolve) => setTimeout(resolve, 30));
		} while (Date.now() < timeoutDeadline);
		assert.ok(timeoutPersisted?.history?.length, "scheduled timeout must finish and persist history");
		assert.equal(timeoutPersisted.result.killed, true);
		assert.equal(timeoutPersisted.history.at(-1).outcome.status, "error");
	} finally {
		await pi.close();
	}
});

test("installed Pi keeps a busy-turn wake out of the editor when a turn aborts", opts, async (t) => {
	const pi = await startLivePi();
	try {
		const { InteractiveMode } = await import(pathToFileURL(path.join(
			pi.codingAgent, "dist/modes/interactive/interactive-mode.js",
		)));
		let busy = true;
		t.mock.getter(pi.session, "isStreaming", () => busy);
		t.mock.getter(pi.session, "isIdle", () => !busy);
		const origSendUserMessage = pi.session.sendUserMessage.bind(pi.session);
		const sent = [];
		t.mock.method(pi.session, "sendUserMessage", async (text, options) => {
			if (!busy) {
				sent.push({ text, options });
				return;
			}
			return origSendUserMessage(text, options);
		});

		const typed = "User follow-up draft";
		await pi.session.followUp(typed);
		const scheduled = await pi.tool("schedule_task").execute("abort-test", {
			action: "shell", scope: "cwd", schedule: "0.05s", command: "printf abort-safe-stdout", wakeOn: "always",
			followUpPrompt: "Inspect the abort-safe output.",
		}, undefined, undefined);
		const id = scheduled.details.task.id;
		await until(() => JSON.parse(fs.readFileSync(pi.stateFile, "utf8")).tasks
			.find((task) => task.id === id)?.history?.length === 1, "shell attempt completed");
		// Allow any post-completion wake dispatch to settle before simulating abort.
		await new Promise((resolve) => setTimeout(resolve, 150));

		let editorText = "";
		const ui = Object.assign(Object.create(InteractiveMode.prototype), {
			compactionQueuedMessages: [],
			editor: { getText: () => editorText, setText: (text) => { editorText = text; } },
			updatePendingMessagesDisplay() {},
			showStatus() {},
		});
		Object.defineProperty(ui, "session", { value: pi.session });
		t.mock.method(pi.session, "abort", async () => {});
		// Matches Pi's abortHandler on Esc or another extension calling ctx.abort().
		ui.restoreQueuedMessagesToEditor({ abort: true });

		assert.equal(editorText, typed, "abort must not move the scheduled wake into the editor");
		assert.equal(
			JSON.parse(fs.readFileSync(pi.stateFile, "utf8")).tasks.find((task) => task.id === id).history[0].wakeDisposition,
			"pending",
		);

		// Turn finishes and settles -> held wake is delivered to the idle session.
		busy = false;
		await pi.session.extensionRunner.emit({ type: "agent_settled", aborted: true });
		await until(() => JSON.parse(fs.readFileSync(pi.stateFile, "utf8")).tasks
			.find((task) => task.id === id)?.history?.[0]?.wakeDisposition === "delivered", "held wake delivered");

		assert.equal(sent.length, 1);
		assert.equal(sent[0].options, undefined);
		assert.match(sent[0].text, /abort-safe-stdout/);
		assert.match(sent[0].text, /Inspect the abort-safe output\./);
	} finally {
		await pi.close();
	}
});
