"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { resolve } = require("node:path");
const { harness } = require("./helpers/runtime-harness.cjs");

const ROOT = resolve(__dirname, "..");
const WIDTH = 200;

// A Pi UI that records widgets and renders component widgets the way Pi does.
async function widgetRuntime() {
	const h = await harness(ROOT, async () => ({ code: 0, stdout: "", stderr: "" }));
	const ui = { widgets: [], statuses: [], notes: [], renders: 0 };
	const tui = { requestRender: () => { ui.renders += 1; } };
	h.context.hasUI = true;
	h.context.ui = {
		notify: (message, level) => ui.notes.push([message, level]),
		setStatus: (key, value) => ui.statuses.push([key, value]),
		setWidget: (key, content, options) => {
			const component = typeof content === "function" ? content(tui, {}) : content;
			ui.widgets.push({ key, component, options });
		},
	};
	ui.current = () => ui.widgets.at(-1)?.component;
	ui.lines = (width = WIDTH) => ui.current()?.render(width);
	ui.click = (button = "left", type = "click") => ui.current().handleMouse({ type, button, x: 0, y: 0 });
	await h.start();
	return { h, ui };
}

async function schedule(h, name, schedule) {
	await h.call("schedule_task", { action: "notify", type: "once", schedule, message: name, name, scope: "session" });
}

test("the widget is one component below the editor, expanded by default, and replaces the footer status", async () => {
	const { h, ui } = await widgetRuntime();
	try {
		await schedule(h, "Nightly", "1h");
		await schedule(h, "Later", "2h");
		const { key, options } = ui.widgets.at(-1);
		assert.equal(key, "scheduler");
		assert.deepEqual({ ...options }, { placement: "belowEditor" });
		const lines = ui.lines();
		assert.equal(lines[0], "⏰ 2 scheduled ▾");
		assert.match(lines[1], /^ {2}✓ Nightly notify\/once in (59m \d+s|1h) \((tomorrow )?at \d{2}:\d{2}\) runs=0$/);
		assert.match(lines[2], /^ {2}✓ Later notify\/once /);
		assert.equal(lines.length, 3);
		// Pi invalidates components on theme changes; the widget has no cached render to drop.
		ui.current().invalidate();
		assert.deepEqual([...ui.lines()], [...lines]);
		assert.deepEqual(ui.statuses.filter(([, value]) => value !== undefined), [], "no separate footer status");
	} finally {
		await h.close();
	}
});

test("clicking the widget collapses it to one line and clicking again expands it", async () => {
	const { h, ui } = await widgetRuntime();
	try {
		await schedule(h, "Nightly", "1h");
		assert.deepEqual({ ...ui.click() }, { handled: true });
		const [collapsed, ...rest] = ui.lines();
		assert.match(collapsed, /^⏰ 1 scheduled ▸ next: Nightly in (59m \d+s|1h)$/);
		assert.deepEqual(rest, []);

		// The collapsed state survives the widget being rebuilt for new data.
		await schedule(h, "Later", "2h");
		assert.match(ui.lines()[0], /^⏰ 2 scheduled ▸ next: Nightly /);
		assert.equal(ui.lines().length, 1);

		ui.click();
		assert.equal(ui.lines()[0], "⏰ 2 scheduled ▾");
		assert.equal(ui.lines().length, 3);
	} finally {
		await h.close();
	}
});

test("only a left click toggles the widget", async () => {
	const { h, ui } = await widgetRuntime();
	try {
		await schedule(h, "Nightly", "1h");
		assert.equal(ui.click("right"), undefined);
		assert.equal(ui.click("left", "move"), undefined);
		assert.equal(ui.click("left", "press"), undefined);
		assert.equal(ui.lines()[0], "⏰ 1 scheduled ▾");
	} finally {
		await h.close();
	}
});

test("the widget shows three tasks and counts the rest", async () => {
	const { h, ui } = await widgetRuntime();
	try {
		for (const [index, name] of ["One", "Two", "Three", "Four", "Five"].entries()) await schedule(h, name, `${index + 1}h`);
		const lines = ui.lines();
		assert.equal(lines[0], "⏰ 5 scheduled ▾");
		assert.deepEqual([...lines.slice(1, 4)].map((line) => line.match(/✓ (\w+)/)[1]), ["One", "Two", "Three"]);
		assert.equal(lines[4], "  … 2 more (/schedules)");
		assert.equal(lines.length, 5);
	} finally {
		await h.close();
	}
});

test("widget lines never exceed the terminal width", async () => {
	const { h, ui } = await widgetRuntime();
	try {
		await schedule(h, "A task with a rather long name", "1h");
		for (const line of ui.lines(20)) assert.ok(line.length <= 20, `${JSON.stringify(line)} fits in 20 columns`);
	} finally {
		await h.close();
	}
});

test("/schedule-widget collapses, expands and toggles the widget from the keyboard", async () => {
	const { h, ui } = await widgetRuntime();
	const run = (args) => h.commands["schedule-widget"].handler(args, h.context);
	try {
		await schedule(h, "Nightly", "1h");
		await run("collapse");
		assert.equal(ui.lines().length, 1);
		assert.deepEqual(ui.notes.at(-1), ["Schedule widget collapsed", "info"]);
		await run("expand");
		assert.equal(ui.lines().length, 2);
		assert.deepEqual(ui.notes.at(-1), ["Schedule widget expanded", "info"]);
		await run("toggle");
		assert.equal(ui.lines().length, 1);
		await run("toggle");
		assert.equal(ui.lines().length, 2);
		await run("bogus");
		assert.deepEqual(ui.notes.at(-1), ["Usage: /schedule-widget [on|off|collapse|expand|toggle]", "warning"]);
	} finally {
		await h.close();
	}
});

for (const mode of ["rpc", undefined]) {
	test(`outside the terminal UI (mode ${mode}) the widget is sent as plain lines, collapsed or expanded`, async () => {
		const { h, ui } = await widgetRuntime();
		h.context.mode = mode;
		try {
			await schedule(h, "Nightly", "1h");
			// RPC mode drops component factories, so the widget must stay a string array there.
			const expanded = ui.current();
			assert.ok(Array.isArray(expanded), "plain lines");
			assert.equal(expanded[0], "⏰ 1 scheduled ▾");
			assert.match(expanded[1], /Nightly/);
			await h.commands["schedule-widget"].handler("collapse", h.context);
			const collapsed = ui.current();
			assert.equal(collapsed.length, 1);
			assert.match(collapsed[0], /^⏰ 1 scheduled ▸ next: Nightly /);
		} finally {
			await h.close();
		}
	});
}
