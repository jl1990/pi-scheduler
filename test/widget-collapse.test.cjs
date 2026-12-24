"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdir, readFile, rm, writeFile } = require("node:fs/promises");
const { dirname, join, resolve } = require("node:path");
const { harness, until } = require("./helpers/runtime-harness.cjs");

const ROOT = resolve(__dirname, "..");
const WIDTH = 200;

// A Pi UI that records widgets and renders component widgets the way Pi does.
async function widgetRuntime({ stateFile, sessionFile, env = {}, mode = "tui", reason, start = true } = {}) {
	const { PI_SCHEDULER_WIDGET: _ignoredWidgetEnv, ...baseEnv } = process.env;
	const sandboxOverrides = stateFile
		? { process: { ...process, env: { ...baseEnv, PI_SCHEDULER_STATE_FILE: stateFile, ...env } } }
		: {};
	const h = await harness(ROOT, async () => ({ code: 0, stdout: "", stderr: "" }), sandboxOverrides);
	if (stateFile) h.stateFile = stateFile;
	if (sessionFile) h.context.sessionManager = { getSessionFile: () => sessionFile };
	h.context.mode = mode;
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
	if (start) await h.events.session_start(reason ? { reason } : {}, h.context);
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

test("PI_SCHEDULER_WIDGET=collapsed starts collapsed on session_start and toggles live", async () => {
	const first = await widgetRuntime();
	const sessionFile = first.h.context.sessionManager.getSessionFile();
	try {
		await schedule(first.h, "Nightly", "1h");
		const second = await widgetRuntime({
			stateFile: first.h.stateFile,
			sessionFile,
			env: { PI_SCHEDULER_WIDGET: "COLLAPSED" },
		});
		try {
			assert.equal(second.ui.lines().length, 1);
			assert.match(second.ui.lines()[0], /^⏰ 1 scheduled ▸ next: Nightly /);

			second.ui.click();
			assert.equal(second.ui.lines()[0], "⏰ 1 scheduled ▾");
			assert.equal(second.ui.lines().length, 2);

			await second.h.commands["schedule-widget"].handler("collapse", second.h.context);
			assert.equal(second.ui.lines().length, 1);
			await second.h.commands["schedule-widget"].handler("expand", second.h.context);
			assert.equal(second.ui.lines().length, 2);
		} finally {
			await second.h.close();
		}

		const rpc = await widgetRuntime({
			stateFile: first.h.stateFile,
			sessionFile,
			env: { PI_SCHEDULER_WIDGET: "collapsed" },
			mode: "rpc",
		});
		try {
			const lines = rpc.ui.current();
			assert.ok(Array.isArray(lines), "plain lines in rpc mode");
			assert.equal(lines.length, 1);
			assert.match(lines[0], /^⏰ 1 scheduled ▸ next: Nightly /);
		} finally {
			await rpc.h.close();
		}
	} finally {
		await first.h.close();
	}
});

test("PI_SCHEDULER_WIDGET=off starts hidden until /schedule-widget on", async () => {
	const first = await widgetRuntime();
	const sessionFile = first.h.context.sessionManager.getSessionFile();
	try {
		await schedule(first.h, "Nightly", "1h");
		const second = await widgetRuntime({
			stateFile: first.h.stateFile,
			sessionFile,
			env: { PI_SCHEDULER_WIDGET: "off" },
		});
		try {
			assert.equal(second.ui.current(), undefined);
			await second.h.commands["schedule-widget"].handler("on", second.h.context);
			assert.equal(second.ui.lines()[0], "⏰ 1 scheduled ▾");
			assert.equal(second.ui.lines().length, 2);
		} finally {
			await second.h.close();
		}
	} finally {
		await first.h.close();
	}
});

test("/schedule-widget and click toggles persist across restarts in widget.json beside tasks.json", async () => {
	const first = await widgetRuntime();
	const sessionFile = first.h.context.sessionManager.getSessionFile();
	const widgetFile = join(dirname(first.h.stateFile), "widget.json");
	try {
		await schedule(first.h, "Nightly", "1h");
		await first.h.commands["schedule-widget"].handler("collapse", first.h.context);
		assert.deepEqual(JSON.parse(await readFile(widgetFile, "utf8")), { version: 1, enabled: true, collapsed: true });

		// Fresh session without PI_SCHEDULER_WIDGET starts collapsed from widget.json.
		const second = await widgetRuntime({ stateFile: first.h.stateFile, sessionFile });
		try {
			assert.equal(second.ui.lines().length, 1);
			assert.match(second.ui.lines()[0], /^⏰ 1 scheduled ▸ next: Nightly /);

			// Clicking expands and persists expanded.
			second.ui.click();
			await second.h.settle();
			assert.deepEqual(JSON.parse(await readFile(widgetFile, "utf8")), { version: 1, enabled: true, collapsed: false });
		} finally {
			await second.h.close();
		}

		// Fresh session picks up the click-expanded state, then disables while collapsed.
		const third = await widgetRuntime({ stateFile: first.h.stateFile, sessionFile });
		try {
			assert.equal(third.ui.lines()[0], "⏰ 1 scheduled ▾");
			await third.h.commands["schedule-widget"].handler("toggle", third.h.context);
			await third.h.commands["schedule-widget"].handler("off", third.h.context);
		} finally {
			await third.h.close();
		}

		// Fresh session starts hidden, and /schedule-widget on restores the persisted collapsed state.
		const fourth = await widgetRuntime({ stateFile: first.h.stateFile, sessionFile });
		try {
			assert.equal(fourth.ui.current(), undefined);
			await fourth.h.commands["schedule-widget"].handler("on", fourth.h.context);
			assert.equal(fourth.ui.lines().length, 1);
			assert.match(fourth.ui.lines()[0], /^⏰ 1 scheduled ▸ next: Nightly /);
		} finally {
			await fourth.h.close();
		}
	} finally {
		await first.h.close();
	}
});

test("PI_SCHEDULER_WIDGET overrides persisted preference on startup while invalid values fall back", async () => {
	const first = await widgetRuntime();
	const sessionFile = first.h.context.sessionManager.getSessionFile();
	const widgetFile = join(dirname(first.h.stateFile), "widget.json");
	try {
		await schedule(first.h, "Nightly", "1h");
		await first.h.commands["schedule-widget"].handler("collapse", first.h.context);

		const expandedOverride = await widgetRuntime({
			stateFile: first.h.stateFile,
			sessionFile,
			env: { PI_SCHEDULER_WIDGET: "expanded" },
		});
		try {
			assert.equal(expandedOverride.ui.lines()[0], "⏰ 1 scheduled ▾");
		} finally {
			await expandedOverride.h.close();
		}

		const invalidEnv = await widgetRuntime({
			stateFile: first.h.stateFile,
			sessionFile,
			env: { PI_SCHEDULER_WIDGET: "bogus" },
		});
		try {
			assert.equal(invalidEnv.ui.lines().length, 1);
			assert.match(invalidEnv.ui.lines()[0], /^⏰ 1 scheduled ▸ next: Nightly /);
		} finally {
			await invalidEnv.h.close();
		}

		// Invalid env with corrupt widget.json falls back to the expanded default.
		await writeFile(widgetFile, "{corrupt", "utf8");
		const fallback = await widgetRuntime({
			stateFile: first.h.stateFile,
			sessionFile,
			env: { PI_SCHEDULER_WIDGET: "bogus" },
		});
		try {
			assert.equal(fallback.ui.lines()[0], "⏰ 1 scheduled ▾");
		} finally {
			await fallback.h.close();
		}
	} finally {
		await first.h.close();
	}
});

test("a widget preference write failure surfaces in the UI without blocking live toggling", async () => {
	const { h, ui } = await widgetRuntime();
	const widgetFile = join(dirname(h.stateFile), "widget.json");
	try {
		await schedule(h, "Nightly", "1h");
		await mkdir(widgetFile);
		await h.commands["schedule-widget"].handler("collapse", h.context);
		assert.equal(ui.lines().length, 1);
		assert.equal(ui.notes.at(-1)[1], "error");
		assert.match(ui.notes.at(-1)[0], /^Failed to persist schedule widget preference:/);
	} finally {
		await rm(widgetFile, { recursive: true, force: true });
		await h.close();
	}
});

test("shutdown waits for a click's background save so a reloaded extension reads the new mode", async () => {
	const { h, ui } = await widgetRuntime();
	const widgetFile = join(dirname(h.stateFile), "widget.json");
	try {
		await schedule(h, "Nightly", "1h");
		ui.click();
		await h.events.session_shutdown({}, h.context);
		assert.deepEqual(JSON.parse(await readFile(widgetFile, "utf8")), { version: 1, enabled: true, collapsed: true });
	} finally {
		await h.close();
	}
});

test("a session that starts while shutdown waits for the widget save keeps its context", async () => {
	const { h, ui } = await widgetRuntime();
	try {
		await schedule(h, "Nightly", "1h");
		ui.click();
		const shutdown = h.events.session_shutdown({}, h.context);
		const start = h.events.session_start({}, h.context);
		await Promise.all([shutdown, start]);

		await h.call("schedule_task", { action: "notify", type: "once", schedule: "0.02s", message: "still here", scope: "session" });
		await until(() => ui.notes.some(([message]) => message.includes("still here")), "notify delivered to the new session");
	} finally {
		await h.close();
	}
});

// Pi builds a new extension instance on /new, /resume, /fork and /reload, so
// these tests start a second instance over the same state, as Pi does.
async function switchTo(previous, reason, env = {}) {
	const sessionFile = previous.h.context.sessionManager.getSessionFile();
	await previous.h.events.session_shutdown({ reason }, previous.h.context);
	return widgetRuntime({ stateFile: previous.h.stateFile, sessionFile, env, reason });
}

for (const reason of ["new", "resume", "fork"]) {
	test(`a /${reason} session switch keeps the live widget mode instead of re-applying PI_SCHEDULER_WIDGET`, async () => {
		const seed = await widgetRuntime();
		await schedule(seed.h, "Nightly", "1h");
		await seed.h.commands["schedule-widget"].handler("expand", seed.h.context);
		const env = { PI_SCHEDULER_WIDGET: "off" };
		const started = await widgetRuntime({ stateFile: seed.h.stateFile, sessionFile: seed.h.context.sessionManager.getSessionFile(), env, reason: "startup" });
		let next;
		try {
			assert.equal(started.ui.current(), undefined, "hidden at startup despite widget.json");
			// Without a toggle, the switch keeps the environment's mode, not the older file.
			next = await switchTo(started, reason, env);
			assert.equal(next.ui.current(), undefined, "still hidden after the switch");
			await next.h.commands["schedule-widget"].handler("on", next.h.context);
			const after = await switchTo(next, reason, env);
			try {
				assert.ok(after.ui.lines().length >= 1, "the live choice survives the next switch");
			} finally {
				await after.h.close();
			}
		} finally {
			await next?.h.close();
			await started.h.close();
			await seed.h.close();
		}
	});
}

test("/reload re-applies PI_SCHEDULER_WIDGET like a fresh start", async () => {
	const env = { PI_SCHEDULER_WIDGET: "collapsed" };
	const seed = await widgetRuntime();
	await schedule(seed.h, "Nightly", "1h");
	const started = await widgetRuntime({ stateFile: seed.h.stateFile, sessionFile: seed.h.context.sessionManager.getSessionFile(), env, reason: "startup" });
	try {
		await started.h.commands["schedule-widget"].handler("expand", started.h.context);
		const reloaded = await switchTo(started, "reload", env);
		try {
			assert.equal(reloaded.ui.lines().length, 1, "collapsed again after /reload");
		} finally {
			await reloaded.h.close();
		}
	} finally {
		await started.h.close();
		await seed.h.close();
	}
});

test("the widget mode applies even when the rest of the first session_start fails", async () => {
	const seed = await widgetRuntime();
	await schedule(seed.h, "Nightly", "1h");
	await seed.h.commands["schedule-widget"].handler("collapse", seed.h.context);
	const tasks = await readFile(seed.h.stateFile, "utf8");
	await rm(seed.h.stateFile);
	await mkdir(seed.h.stateFile);
	const { h, ui } = await widgetRuntime({ stateFile: seed.h.stateFile, sessionFile: seed.h.context.sessionManager.getSessionFile(), start: false });
	try {
		await assert.rejects(h.events.session_start({}, h.context));
		await rm(h.stateFile, { recursive: true });
		await writeFile(h.stateFile, tasks);
		await h.events.session_start({}, h.context);
		assert.equal(ui.lines().length, 1, "collapsed from widget.json on the retried start");
	} finally {
		await h.close();
		await seed.h.close();
	}
});

test("task labels do not inject terminal commands into either widget view", async () => {
	const { h, ui } = await widgetRuntime();
	try {
		await schedule(h, "A\x1b[2JB", "1h");
		assert.match(ui.lines()[1], /✓ AB notify/);
		ui.click();
		assert.match(ui.lines()[0], /next: AB /);
	} finally {
		await h.close();
	}
});

test("a click from a previous session cannot change the active widget", async () => {
	const { h, ui } = await widgetRuntime();
	try {
		await schedule(h, "Later", "1h");
		const previous = ui.current();
		await h.events.session_shutdown({ reason: "switch" }, h.context);
		await h.events.session_start({ reason: "resume" }, h.context);
		assert.equal(previous.handleMouse({ type: "click", button: "left" }), undefined);
		assert.equal(ui.lines().length, 2);
	} finally {
		await h.close();
	}
});
