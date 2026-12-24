import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Runtime } from "./runtime.ts";
import type { Turns } from "./turns.ts";
import type { WakeDelivery } from "./wake-delivery.ts";
import type { createWidget } from "./widget.ts";
import type { Scheduler } from "./scheduler.ts";
import { isSingleShot, taskRunsHere, isRunOwnerActive } from "./scope.ts";

const core = require("./scheduler-core.cjs");
const coordination = require("./scheduler-coordination.cjs");

const SHUTDOWN_SAVE_TIMEOUT_MS = 1_000;
// Longest time Pi may take to turn the user's prompt into a turn before wakes go first.
const PROMPT_HOLD_MS = 30_000;
// Pi sends the prompt of its command line some time after all extensions started.
const STARTUP_PROMPT_HOLD_MS = 3_000;
// Longest time that a launch goes on after /reload, in case Pi never ends it.
const RELOADED_LAUNCH_MS = 5 * 60_000;

export function registerSessionLifecycle(
	pi: ExtensionAPI, runtime: Runtime, turns: Turns, delivery: WakeDelivery,
	scheduler: Scheduler, widget: ReturnType<typeof createWidget>,
) {
	const { session: state, instanceId, isSessionActive, transactTasks, runInBackground } = runtime;
	const { isReplaced, sessionOf, isLaunching, isHeldForPrompt, holdWakesForPrompt, releasePromptHold } = turns;
	const { resetQueue, turnChanged, confirmWakeStarted, scheduleWakeDrain, recoverWakes, discardWakes,
		expireOldWakes, deliverInterruptedNotices, saveSentWakes } = delivery;
	const { rescheduleAll, clearTimers, startStateRefresh, refreshLoop, catchUpOverdueCronTasks } = scheduler;
	const { startWidgetTick, stopWidgetTick } = widget;
	// A /reload ended this instance before Pi started it.
	let endedUnstarted = false;

	// Pi waits for shutdown handlers, so a locked store must not hold up quitting.
	async function waitBeforeShutdown(...saves: Promise<void>[]): Promise<void> {
		let deadline: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			Promise.all(saves),
			new Promise((resolve) => { deadline = setTimeout(resolve, SHUTDOWN_SAVE_TIMEOUT_MS); }),
		]);
		clearTimeout(deadline);
	}

	// Pi emits this after the session_start handlers of all extensions.
	pi.on("resources_discover", (event, ctx) => {
		if (event.reason === "reload") return;
		const session = sessionOf(ctx);
		if (isLaunching(session) && !isHeldForPrompt(session)) holdWakesForPrompt(ctx, STARTUP_PROMPT_HOLD_MS);
		coordination.launches.set(session, 0);
	});

	pi.on("input", (event, ctx) => {
		// Input for a running turn is queued into it and starts no turn of its own.
		if (!isReplaced(ctx) && !ctx.isIdle()) return;
		// Another extension can send a message before Pi sends its first prompt.
		if (event.source !== "extension") coordination.launches.set(sessionOf(ctx), 0);
		// Another extension can handle the input without a turn, so do not wait forever.
		holdWakesForPrompt(ctx, PROMPT_HOLD_MS);
	});

	pi.on("agent_start", (_event, ctx) => {
		releasePromptHold(ctx);
		turnChanged();
	});

	pi.on("message_start", (event, ctx) => {
		const message: any = event.message;
		if (message.role !== "custom" || message.customType !== "scheduled-task" || !message.details?.attemptId) return;
		confirmWakeStarted(message.details.attemptId, ctx);
	});

	for (const eventName of ["agent_settled", "agent_end", "session_compact", "session_compact_failed"] as const) {
		pi.on(eventName as any, (_event: any, ctx: ExtensionContext) => {
			turnChanged();
			scheduleWakeDrain(ctx, state.generation);
		});
	}

	pi.on("session_start", async (event, ctx) => {
		// Pi goes on with its launch, and the context may not throw yet.
		if (endedUnstarted || isReplaced(ctx)) return;
		coordination.liveWakeOwners.add(instanceId);
		state.active = ctx;
		turns.attach(ctx);
		const generation = ++state.generation;
		if (event?.reason === "startup") coordination.launches.set(ctx.sessionManager, Infinity);
		const holdMs = (coordination.promptHolds.get(ctx.sessionManager) ?? 0) - performance.now();
		if (holdMs > 0 && ctx.isIdle()) holdWakesForPrompt(ctx, holdMs);
		else releasePromptHold(ctx);
		const droppedHeldWakes = resetQueue();
		const catchUpOptions = core.parseCatchUpOptions(process.env);
		state.catchUp = { ...catchUpOptions, remaining: catchUpOptions.maxFire, running: false, waiting: new Set() };
		await widget.restore(event?.reason);
		const recovery = transactTasks((current, wakes) => {
			// Only this instance can have left an unacknowledged wake on a session switch.
			const leaked = wakes.filter(wake => wake.pid === process.pid && wake.instanceId === instanceId);
			discardWakes(current, wakes, [...droppedHeldWakes, ...leaked]);
			expireOldWakes(current, wakes);
			core.expireOverdueTasks(current, new Date());
			core.failMissedLastCrons(current.filter((task) => taskRunsHere(task, ctx)), new Date(), catchUpOptions);
			return { interrupted: core.recoverInterruptedTasks(current, new Date(), { isOwnerActive: isRunOwnerActive }), pending: wakes };
		});
		let recovered;
		try {
			recovered = await recovery;
		} catch (error) {
			// The refresh loop recovers and arms the tasks once the store works again.
			if (isSessionActive(ctx, generation)) {
				state.rescheduleAfterRefresh = true;
				startWidgetTick(ctx, generation);
				startStateRefresh(generation);
			}
			throw error;
		}
		const { interrupted, pending } = recovered;
		if (!isSessionActive(ctx, generation)) return;

		// The refresh loop retries recovery, so a store failure must not stop startup.
		await runInBackground(() => recoverWakes(pending, ctx, generation), ctx, generation, "Failed to recover pending scheduled wakes");
		if (!isSessionActive(ctx, generation)) return;
		if (interrupted.length > 0 && ctx.hasUI) {
			ctx.ui.notify(
				`Recovered ${interrupted.length} task(s) interrupted before completion; recurring tasks were rescheduled`,
				"warning",
			);
		}

		rescheduleAll(generation);
		startWidgetTick(ctx, generation);
		startStateRefresh(generation);
		// A turn cannot start inside this handler. Follow-ups wait for the drain,
		// like recovered wakes.
		await runInBackground(() => deliverInterruptedNotices(ctx, generation, () => false), ctx, generation, "Failed to deliver interrupted task notice");
		scheduleWakeDrain(ctx, generation);
		runInBackground(() => catchUpOverdueCronTasks(ctx, generation), ctx, generation, "Failed to catch up missed cron tasks");
	});

	pi.on("session_shutdown", async (event, ctx) => {
		if (state.generation === 0) endedUnstarted = true;
		const generation = ++state.generation;
		// /reload keeps the session, so its next instance delivers what this one
		// could not. A single-shot session leaves that to the next one to open it.
		// Only the wakes of a session file are saved to be recovered.
		state.keepUnsentWakes = event?.reason === "reload" || isSingleShot(ctx);
		const droppedHeldWakes = resetQueue().filter((wake) => !(state.keepUnsentWakes && wake.sessionFile));
		clearTimers();
		turns.detach(ctx, event?.reason === "reload");
		const session = sessionOf(ctx);
		if (isLaunching(session) || (endedUnstarted && !coordination.launches.has(session))) coordination.launches.set(session, performance.now() + RELOADED_LAUNCH_MS);
		stopWidgetTick();
		refreshLoop.stop();
		if (ctx.hasUI) {
			ctx.ui.setWidget("scheduler", undefined);
		}
		state.active = undefined;
		const suppressed = droppedHeldWakes.length === 0 ? Promise.resolve() : coordination.runInBackground(
			() => transactTasks((current, wakes) => discardWakes(current, wakes, droppedHeldWakes)),
			(error: any) => console.error(`Failed to mark held scheduled wakes suppressed on shutdown: ${error?.message ?? String(error)}`),
		);
		await waitBeforeShutdown(suppressed, saveSentWakes(ctx));
		// Last, so the teardown above stays synchronous: a reload starts a new
		// store with its own queue, and it must read the last click.
		await widget.flush();
		if (generation === state.generation) coordination.liveWakeOwners.delete(instanceId);
	});
}
