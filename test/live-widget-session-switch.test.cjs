"use strict";

// Pi builds a new extension instance for every /new, /resume and /fork in the
// same process. The unit harness reuses one instance, so the widget mode
// across a session switch is only proven here, against the installed Pi.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { startLivePi } = require("./helpers/live-pi-session.cjs");

const live = process.env.PI_SCHEDULER_LIVE_TESTS === "1";
const opts = live ? {} : { skip: "set PI_SCHEDULER_LIVE_TESTS=1 to run installed-Pi smoke tests" };

// A UI context that records the scheduler widget and ignores everything else.
function recordingUI() {
	const ui = { widget: undefined };
	// Pi copies the context's methods, so a Proxy would not do: list them.
	const ignored = ["addAutocompleteProvider", "confirm", "editor", "getAllThemes", "getEditorComponent", "getEditorText",
		"getTheme", "getToolsExpanded", "input", "notify", "onTerminalInput", "pasteToEditor", "select", "setEditorComponent",
		"setEditorText", "setFooter", "setHeader", "setHiddenThinkingLabel", "setStatus", "setTheme", "setTitle",
		"setToolsExpanded", "setWorkingIndicator", "setWorkingMessage", "setWorkingVisible"];
	ui.context = Object.fromEntries(ignored.map((name) => [name, () => undefined]));
	ui.context.setWidget = (key, content) => {
		if (key !== "scheduler") return;
		ui.widget = typeof content === "function" ? content({ requestRender() {} }, {}) : content;
	};
	ui.lines = () => (ui.widget === undefined ? undefined : Array.isArray(ui.widget) ? ui.widget : ui.widget.render(200));
	return ui;
}

async function command(pi, name, args) {
	const found = pi.runner.getCommand(name);
	assert.ok(found, `command /${name} is registered`);
	await found.handler(args, pi.runner.createCommandContext());
}

test("a real /new session switch keeps the live widget mode instead of re-applying PI_SCHEDULER_WIDGET", opts, async () => {
	const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-scheduler-live-switch-"));
	const previousWidget = process.env.PI_SCHEDULER_WIDGET;
	process.env.PI_SCHEDULER_WIDGET = "off";
	const sessions = [];
	async function open(reason) {
		const ui = recordingUI();
		const pi = await startLivePi({ agentDir, uiContext: ui.context, sessionStartEvent: { type: "session_start", reason } });
		sessions.push(pi);
		return { pi, ui };
	}
	async function close(pi) {
		sessions.splice(sessions.indexOf(pi), 1);
		await pi.close();
	}
	try {
		// An older saved preference says expanded; the environment says off.
		fs.writeFileSync(path.join(agentDir, "widget.json"), JSON.stringify({ version: 1, enabled: true, collapsed: false }));

		const first = await open("startup");
		await first.pi.tool("schedule_task").execute("s", { action: "notify", type: "once", schedule: "1h", message: "x", name: "Nightly", scope: "global" }, undefined, undefined);
		assert.equal(first.ui.lines(), undefined, "hidden at startup: the environment wins over widget.json");
		await close(first.pi);

		const second = await open("new");
		assert.equal(second.ui.lines(), undefined, "still hidden after /new without any toggle");
		await command(second.pi, "schedule-widget", "on");
		assert.ok(second.ui.lines()?.length >= 1, "shown after /schedule-widget on");
		await close(second.pi);

		const third = await open("new");
		assert.ok(third.ui.lines()?.length >= 1, "the live choice survives the next /new");
		await close(third.pi);

		const reloaded = await open("reload");
		assert.equal(reloaded.ui.lines(), undefined, "/reload re-applies the environment");
		await close(reloaded.pi);
	} finally {
		for (const pi of sessions.splice(0)) await pi.close();
		if (previousWidget === undefined) delete process.env.PI_SCHEDULER_WIDGET;
		else process.env.PI_SCHEDULER_WIDGET = previousWidget;
		fs.rmSync(agentDir, { recursive: true, force: true });
	}
});
