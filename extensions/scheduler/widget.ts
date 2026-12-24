import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { plainText, taskLabel } from "./messages.ts";
import type { ScheduledTask } from "./types.ts";

const core = require("./scheduler-core.cjs");
const { pendingForDisplay } = require("./domain/task-formatting.cjs");
const { createWidgetStore } = require("./widget-store.cjs");

// The widget shows second-level countdowns, so re-render it as time passes.
const WIDGET_TICK_INTERVAL_MS = 1_000;
const ENABLE = ["on", "true", "1", ""];
const DISABLE = ["off", "false", "0"];

type WidgetView = { expanded: string[]; collapsed: string };

type WidgetDependencies = {
	stateFile: string;
	visibleTasks(ctx: ExtensionContext): ScheduledTask[];
	isSessionActive(ctx: ExtensionContext, generation: number): boolean;
	runInBackground(run: () => unknown, ctx: ExtensionContext, generation: number, label: string): Promise<void>;
	getGeneration(): number;
};

export function createWidget({ stateFile, visibleTasks, isSessionActive, runInBackground, getGeneration }: WidgetDependencies) {
	const widgetStore = createWidgetStore({ stateFile });
	let widgetEnabled = true;
	let widgetCollapsed = false;
	let renderedWidget: string | undefined;
	let widgetTick: ReturnType<typeof setInterval> | undefined;

	async function restore(reason?: string): Promise<void> {
		// Pi launch and /reload resolve the mode from the environment, then
		// widget.json; a session switch in the same process keeps the live mode.
		const switching = reason === "new" || reason === "resume" || reason === "fork";
		const widgetPreference = (switching ? widgetStore.live() : undefined)
			?? core.parseWidgetPreference(process.env)
			?? await widgetStore.read()
			?? { enabled: true, collapsed: false };
		// Apply it before anything else can fail or supersede this start.
		widgetEnabled = widgetPreference.enabled;
		widgetCollapsed = widgetPreference.collapsed;
		widgetStore.remember(widgetPreference);
	}

	function persistWidgetPreference(ctx: ExtensionContext, generation: number): Promise<void> {
		const preference = { enabled: widgetEnabled, collapsed: widgetCollapsed };
		widgetStore.remember(preference);
		return runInBackground(
			() => widgetStore.write(preference),
			ctx,
			generation,
			"Failed to persist schedule widget preference",
		);
	}

	function setWidgetView(ctx: ExtensionContext, view: WidgetView | undefined, onlyIfChanged: boolean): void {
		const rendered = view && JSON.stringify(view);
		if (onlyIfChanged && rendered === renderedWidget) return;
		renderedWidget = rendered;
		if (!view) {
			ctx.ui.setWidget("scheduler", undefined);
			return;
		}
		// RPC and older Pi builds only accept plain lines (RPC drops component factories).
		if (ctx.mode !== "tui") {
			ctx.ui.setWidget("scheduler", widgetCollapsed ? [view.collapsed] : view.expanded, { placement: "belowEditor" });
			return;
		}
		// The component reads widgetCollapsed on every render, so a click (Pi's
		// fullscreen mode routes mouse events to components) toggles it in place.
		const generation = getGeneration();
		ctx.ui.setWidget("scheduler", () => ({
			render: (width: number) => (widgetCollapsed ? [view.collapsed] : view.expanded)
				.map((line) => truncateToWidth(line, width)),
			invalidate() {},
			handleMouse(event: { type: string; button: string }) {
				if (event.type !== "click" || event.button !== "left" || generation !== getGeneration()) return undefined;
				widgetCollapsed = !widgetCollapsed;
				void persistWidgetPreference(ctx, generation);
				return { handled: true };
			},
		}), { placement: "belowEditor" });
	}

	// Callers check ctx.hasUI first (the widget tick is only started with a UI).
	function updateWidget(ctx: ExtensionContext, onlyIfChanged = false): void {
		const pending = widgetEnabled ? pendingForDisplay(visibleTasks(ctx)) : [];
		if (pending.length === 0) {
			setWidgetView(ctx, undefined, onlyIfChanged);
			return;
		}

		const count = `⏰ ${pending.length} scheduled`;
		const expanded = [`${count} ▾`];
		let collapsed = "";
		for (const task of pending.slice(0, 3)) {
			// Enabled pending tasks always have nextRun and runCount; fallbacks cover hand-edited state.
			/* node:coverage disable */
			const relative = task.nextRun ? core.formatRelativeTime(task.nextRun) : "no next run";
			const absolute = task.nextRun ? core.formatAbsoluteTime(task.nextRun) : "";
			const when = absolute ? `${relative} (${absolute})` : relative;
			/* node:coverage enable */
			const label = plainText(taskLabel(task)).replace(/\s+/g, " ");
			const last = task.lastStatus ? ` last=${plainText(task.lastStatus)}` : "";
			/* node:coverage disable */
			expanded.push(`  ✓ ${label} ${task.action}/${task.type} ${when} runs=${task.runCount ?? 0}${last}`);
			/* node:coverage enable */
			collapsed ||= `${count} ▸ next: ${label} ${relative}`;
		}
		if (pending.length > 3) expanded.push(`  … ${pending.length - 3} more (/schedules)`);
		setWidgetView(ctx, { expanded, collapsed }, onlyIfChanged);
	}

	function stopWidgetTick(): void {
		if (widgetTick !== undefined) clearInterval(widgetTick);
		widgetTick = undefined;
		renderedWidget = undefined;
	}

	function startWidgetTick(ctx: ExtensionContext, generation: number): void {
		stopWidgetTick();
		if (!ctx.hasUI) return;
		widgetTick = setInterval(() => {
			try {
				if (isSessionActive(ctx, generation)) updateWidget(ctx, true);
			} catch {
				// A closed UI must not turn a cosmetic refresh into an uncaught exception.
			}
		}, WIDGET_TICK_INTERVAL_MS);
		widgetTick?.unref?.();
	}

	function updateStatus(ctx: ExtensionContext): void {
		if (!ctx.hasUI) return;
		updateWidget(ctx);
	}

	function registerCommand(pi: ExtensionAPI): void {
		pi.registerCommand("schedule-widget", {
			description: "Turn the scheduled-actions widget on or off, or collapse/expand it (also by clicking it)",
			handler: async (args, ctx) => {
				const value = args.trim().toLowerCase();
				let message: string;
				if (ENABLE.includes(value) || DISABLE.includes(value)) {
					widgetEnabled = ENABLE.includes(value);
					message = `Schedule widget ${widgetEnabled ? "enabled" : "disabled"}`;
				} else if (value === "collapse" || value === "expand" || value === "toggle") {
					widgetCollapsed = value === "toggle" ? !widgetCollapsed : value === "collapse";
					message = `Schedule widget ${widgetCollapsed ? "collapsed" : "expanded"}`;
				} else {
					ctx.ui.notify("Usage: /schedule-widget [on|off|collapse|expand|toggle]", "warning");
					return;
				}
				updateStatus(ctx);
				ctx.ui.notify(message, "info");
				await persistWidgetPreference(ctx, getGeneration());
			},
		});
	}

	return { restore, registerCommand, updateStatus, startWidgetTick, stopWidgetTick, flush: widgetStore.flush };
}
