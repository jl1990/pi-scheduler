"use strict";

// Runs the installed `pi -p` and `pi --mode json` as a user would. The only
// model is a stub on the loopback interface, there is no provider key, and
// every other request goes to a dead proxy.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const core = require("../extensions/scheduler/scheduler-core.cjs");
const { installedPiPackage } = require("./helpers/live-pi-session.cjs");

const live = process.env.PI_SCHEDULER_LIVE_TESTS === "1";
const opts = live ? {} : { skip: "set PI_SCHEDULER_LIVE_TESTS=1 to run the installed pi -p" };
const EXTENSION = path.resolve(__dirname, "../extensions/scheduler/index.ts");
const DEAD_PID = 2147483647;
const PAST = new Date(Date.now() - 60_000);

async function pi(t) {
	const requests = [];
	const server = http.createServer((request, response) => {
		let body = "";
		request.on("data", (data) => { body += data; });
		request.on("end", async () => {
			// Give overdue tasks time to run while the answer is under way.
			await new Promise((resolve) => setTimeout(resolve, 500));
			const { messages } = JSON.parse(body);
			requests.push(messages.filter(({ role }) => role === "user")
				.map(({ content }) => (typeof content === "string" ? content : content.map(({ text }) => text).join(""))));
			response.writeHead(200, { "content-type": "text/event-stream" });
			const send = (choice, rest) => response.write(`data: ${JSON.stringify({
				id: "1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, ...choice }], ...rest,
			})}\n\n`);
			send({ delta: { role: "assistant", content: "STUB ANSWER" }, finish_reason: null });
			send({ delta: {}, finish_reason: "stop" }, { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
			response.end("data: [DONE]\n\n");
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-scheduler-live-print-"));
	t.after(() => {
		server.close();
		fs.rmSync(home, { recursive: true, force: true });
	});
	const cwd = path.join(home, "cwd");
	const agentDir = path.join(home, "agent");
	const stateFile = path.join(home, "tasks.json");
	fs.mkdirSync(cwd);
	fs.mkdirSync(agentDir);
	fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({ providers: { stub: {
		baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "stub", models: [{ id: "m" }],
	} } }));
	const cli = path.join(process.env.PI_SCHEDULER_PI_PACKAGE || installedPiPackage(), "dist/cli.js");
	return {
		cwd, requests,
		save: (tasks) => fs.writeFileSync(stateFile, JSON.stringify({ version: 2, revision: 1, tasks, pendingWakes: [] })),
		state: () => JSON.parse(fs.readFileSync(stateFile, "utf8")),
		sessionFile: () => path.resolve(agentDir, fs.readdirSync(agentDir, { recursive: true }).find((file) => file.endsWith(".jsonl"))),
		run: (...args) => new Promise((resolve) => {
			const child = spawn(process.execPath, [cli, "--no-extensions", "-e", EXTENSION, "--provider", "stub", "--model", "m", ...args], {
				cwd, stdio: ["ignore", "pipe", "pipe"], timeout: 30_000,
				env: {
					PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_SCHEDULER_STATE_FILE: stateFile,
					HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1",
				},
			});
			let output = "";
			let errors = "";
			child.stdout.on("data", (data) => { output += data; });
			child.stderr.on("data", (data) => { errors += data; });
			child.on("close", (code) => resolve({ code, output, errors }));
		}),
	};
}

test("real Pi: pi -p --continue answers the question and leaves the follow-ups to the next session", opts, async (t) => {
	const host = await pi(t);
	assert.equal((await host.run("-p", "FIRST")).code, 0);
	const sessionFile = host.sessionFile();
	const session = { type: "once", schedule: "1s", scope: "session", sessionFile, cwd: host.cwd };
	const interrupted = core.createScheduledTask({ ...session, action: "shell", command: "deploy", wakeOn: "always" }, PAST);
	core.markScheduledTaskRunning([interrupted], interrupted.id, PAST, { runOwner: { pid: DEAD_PID, attemptId: "lost", sessionFile } });
	const own = core.createScheduledTask({ ...session, action: "prompt", prompt: "SCHEDULED" }, PAST);
	host.save([interrupted, own]);
	host.requests.length = 0;

	const { code, output, errors } = await host.run("-p", "--continue", "QUESTION", "SECOND QUESTION");
	assert.equal(code, 0, errors);
	assert.match(output, /STUB ANSWER/);
	assert.deepEqual(host.requests, [["FIRST", "QUESTION"], ["FIRST", "QUESTION", "SECOND QUESTION"]]);
	const { tasks: [followUp, prompt], pendingWakes } = host.state();
	assert.deepEqual(followUp.history.map((run) => [run.outcome.status, run.wakeDisposition]), [["interrupted", "pending"]]);
	assert.deepEqual(prompt.history.map((run) => [run.outcome.status, run.wakeDisposition]), [["success", "pending"]]);
	assert.equal(pendingWakes.length, 1);
});

for (const mode of [["-p"], ["--mode", "json"]]) {
	test(`real Pi: pi ${mode.join(" ")} leaves shared tasks alone`, opts, async (t) => {
		const host = await pi(t);
		const shared = ["cwd", "global"].flatMap((scope) => {
			const input = { action: "prompt", prompt: "SCHEDULED", scope, cwd: host.cwd };
			const cron = core.createScheduledTask({ ...input, type: "cron", schedule: "0 * * * * *" }, new Date(Date.now() - 3 * 60_000));
			return [core.createScheduledTask({ ...input, type: "once", schedule: "1s" }, PAST), cron];
		});
		host.save(shared);
		const { code, output, errors } = await host.run(...mode, "QUESTION");
		assert.equal(code, 0, errors);
		assert.match(output, /STUB ANSWER/);
		assert.deepEqual(host.requests, [["QUESTION"]]);
		for (const [index, task] of host.state().tasks.entries()) {
			assert.equal(task.status, "pending");
			assert.equal(task.runCount, 0);
			assert.equal(task.nextRun, shared[index].nextRun);
		}
	});
}
