import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createRuntime, STATE_FILE } from "./runtime.ts";
import { createTurns } from "./turns.ts";
import { createWakeDelivery } from "./wake-delivery.ts";
import { createTaskExecutor } from "./task-executor.ts";
import { createScheduler } from "./scheduler.ts";
import { createWidget } from "./widget.ts";
import { registerSessionLifecycle } from "./session-lifecycle.ts";
import { registerMessageRenderer } from "./messages.ts";
import { createTaskActions } from "./task-actions.ts";
import { registerCommands } from "./commands.ts";
import { registerTools } from "./tools.ts";

export default function schedulerExtension(pi: ExtensionAPI) {
	// Only Pi event handlers start work. The callbacks connect the store and
	// prompt timers to their consumers after the instance is fully assembled.
	const runtime = createRuntime(pi, () => scheduler.rescheduleAll());
	const { transactTasks, unlistedTasks, loadTasks, visibleTasks, recordMessage, isSessionActive, runInBackground } = runtime;
	const turns = createTurns(runtime, (ctx, generation) => delivery.scheduleWakeDrain(ctx, generation));
	const delivery = createWakeDelivery(runtime, turns);
	const widget = createWidget({
		stateFile: STATE_FILE, visibleTasks, isSessionActive, runInBackground,
		getGeneration: () => runtime.session.generation,
	});
	const { updateStatus } = widget;
	const executor = createTaskExecutor(pi, runtime, turns, delivery, updateStatus, generation => scheduler.rescheduleAll(generation));
	const scheduler = createScheduler(runtime, turns, delivery, executor, updateStatus);
	const { rescheduleAll, forgetTask } = scheduler;
	const actions = createTaskActions({ transactTasks, rescheduleAll, unlistedTasks, forgetTask, loadTasks, visibleTasks, updateStatus });

	registerMessageRenderer(pi);
	registerSessionLifecycle(pi, runtime, turns, delivery, scheduler, widget);
	registerCommands(pi, actions, recordMessage);
	widget.registerCommand(pi);
	registerTools(pi, actions);
}
