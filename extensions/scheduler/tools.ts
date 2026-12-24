import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { Static } from "typebox";
import { Type } from "typebox";
import type { TaskActions } from "./task-actions.ts";
import type { ScheduledTask } from "./types.ts";
import { cancellationMessage, taskCreatedText } from "./messages.ts";

const core = require("./scheduler-core.cjs");

const ACTIONS: string[] = [...core.VALID_ACTIONS];
const TYPES: string[] = [...core.VALID_TYPES];
const SCOPES: string[] = [...core.VALID_SCOPES];
const WAKE_ON: string[] = [...core.VALID_WAKE_ON];
const STOP_ON: string[] = [...core.VALID_STOP_ON];
const MANAGE_ACTIONS = ["enable", "disable", "remove", "update", "cleanup"] as const;

export function registerTools(pi: ExtensionAPI, actions: TaskActions) {
	function taskResult(ctx: ExtensionContext, task: ScheduledTask, text: string) {
		return {
			content: [{ type: "text" as const, text }],
			details: { task, pending: core.pendingTasks(actions.visibleTasks(ctx)) },
		};
	}

	const scheduleParameters = Type.Object({
		action: StringEnum(ACTIONS, {
			description: "What to do at the scheduled time. Use prompt to wake the agent.",
			default: "prompt",
		}),
		type: Type.Optional(
			StringEnum(TYPES, { description: "Schedule type: once (default), interval, or cron.", default: "once" }),
		),
		when: Type.Optional(
			Type.String({
				description: "Backward-compatible alias for schedule, e.g. '5m', 'in 10 minutes', 'tomorrow at 9am'.",
			}),
		),
		schedule: Type.Optional(
			Type.String({ description: "Schedule string. once: '5m'/'tomorrow at 9am'; interval: '5m'; cron: '0 */5 * * * *'." }),
		),
		name: Type.Optional(Type.String({ description: "Optional human-readable task name." })),
		description: Type.Optional(Type.String({ description: "Optional task description." })),
		scope: Type.Optional(StringEnum(SCOPES, { description: "Task scope. Default session.", default: "session" })),
		enabled: Type.Optional(Type.Boolean({ description: "Whether the task starts enabled. Default true." })),
		maxRuns: Type.Optional(Type.Number({ description: "Disable after this many runs. Useful for bounded polling.", minimum: 1 })),
		backoff: Type.Optional(Type.Object({ factor: Type.Number({ description: "Multiplicative interval factor greater than 1." }), maxInterval: Type.String({ description: "Maximum interval, e.g. '15m'." }) })),
		expiresIn: Type.Optional(Type.String({ description: "Optional positive duration after which this task expires (for example, '2h')." })),
		message: Type.Optional(Type.String({ description: "Message for notify/message actions." })),
		prompt: Type.Optional(Type.String({ description: "User prompt to inject for prompt actions." })),
		command: Type.Optional(Type.String({ description: "Shell command to run for shell actions." })),
		payload: Type.Optional(Type.String({ description: "Generic payload fallback for any action." })),
		cwd: Type.Optional(Type.String({ description: "Working directory for shell actions; defaults to current cwd." })),
		timeoutMs: Type.Optional(Type.Number({ description: "Shell timeout in milliseconds.", minimum: 1000 })),
		wakeOn: Type.Optional(StringEnum(WAKE_ON, { description: "For shell actions: when to wake the agent. 'change' wakes after the first run only when stdout, stderr, exit status, or killed state changes. Default always if a prompt is configured, otherwise never." })),
		stopOn: Type.Optional(StringEnum(STOP_ON, { description: "For shell actions: disable a recurring task after a matching result. Default never." })),
		quiet: Type.Optional(Type.Boolean({ description: "For shell actions: suppress the start notification and non-waking completion notices. Defaults to true for interval and cron tasks whose wakeOn is not 'always' (false for once); set false to restore them." })),
		followUpPrompt: Type.Optional(
			Type.String({ description: "For shell actions: generic follow-up instruction sent with stdout/stderr." }),
		),
		successPrompt: Type.Optional(Type.String({ description: "For shell actions: follow-up instruction used on exit code 0." })),
		failurePrompt: Type.Optional(Type.String({ description: "For shell actions: follow-up instruction used on non-zero/timeout." })),
		title: Type.Optional(Type.String({ description: "Backward-compatible human-readable title alias." })),
		triggerTurn: Type.Optional(
			Type.Boolean({ description: "For message actions: whether the message should trigger an agent turn. Default true." }),
		),
	});

	pi.registerTool({
		name: "schedule_task",
		label: "Schedule Task",
		description:
			"Schedule a future or recurring action in this Pi session: notify the user, wake the agent with a prompt, run a shell command, or send a custom message.",
		promptSnippet: "Schedule future/recurring notify, prompt, shell, or message actions in the current Pi session",
		promptGuidelines: [
			"Use schedule_task when the user asks to do something later, when waiting on external systems such as CI/CD pipelines, or when the agent needs to wake itself up to continue work.",
			"Use schedule_task type='once' for one-shot work, type='interval' for repeated polling, and type='cron' for calendar-style schedules.",
			"Prefer schedule_task action='shell' with followUpPrompt/failurePrompt when a fixed command should run later and its output should be reviewed by the agent.",
			"For bounded polling workflows, set maxRuns so interval tasks do not run forever.",
		],
		parameters: scheduleParameters,
		prepareArguments(args) {
			// Pi validates after this compatibility step. Preserve malformed input
			// so its validator can report the original error.
			const original = args as Static<typeof scheduleParameters>;
			if (!args || typeof args !== "object") return original;
			const input = args as Record<string, unknown>;
			if (input.schedule === undefined && input.when === undefined && typeof input.whenText === "string") {
				return { ...original, when: input.whenText };
			}
			return original;
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const task = await actions.create(params, ctx);
			return taskResult(ctx, task, taskCreatedText(task));
		},
		renderCall(args, theme) {
			return new Text(
				`${theme.fg("toolTitle", theme.bold("schedule_task"))} ${theme.fg("muted", String(args.action ?? "prompt"))}/${theme.fg("muted", String(args.type ?? "once"))} ${theme.fg("accent", args.schedule ?? args.when ?? "")}`,
				0,
				0,
			);
		},
		renderResult(result, _options, theme, context) {
			const text = result.content?.[0];
			return new Text((context?.isError ? theme.fg("error", "✗ ") : theme.fg("success", "✓ ")) + (text?.type === "text" ? text.text : "Scheduled"), 0, 0);
		},
	});

	pi.registerTool({
		name: "list_scheduled_tasks",
		label: "List Scheduled Tasks",
		description: "List pending or all scheduled tasks visible to the current Pi session.",
		promptSnippet: "List pending/all scheduled future or recurring actions visible to the current Pi session",
		parameters: Type.Object({
			includeAll: Type.Optional(Type.Boolean({ description: "Include disabled, fired, cancelled, and failed tasks. Default false." })),
			includeHistory: Type.Optional(Type.Boolean({ description: "Include compact per-run history. Default false." })),
			id: Type.Optional(Type.String({ description: "List only the task with this id or unique id prefix, even if it is inactive. Its run history needs includeHistory." })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const { text, tasks } = await actions.list(ctx, params);
			return { content: [{ type: "text", text }], details: { tasks } };
		},
	});

	pi.registerTool({
		name: "cancel_scheduled_task",
		label: "Cancel Scheduled Task",
		description: "Cancel a scheduled task by id or id prefix. Requests a stop if its shell command is running.",
		promptSnippet: "Cancel a scheduled task by id or prefix",
		parameters: Type.Object({
			id: Type.String({ description: "Task id or unique id prefix." }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const task = await actions.mutate(ctx, "cancel", params.id);
			return taskResult(ctx, task, cancellationMessage(task));
		},
	});

	pi.registerTool({
		name: "manage_scheduled_task",
		label: "Manage Scheduled Task",
		description: "Enable, disable, remove, update, or cleanup scheduled tasks visible to this Pi session.",
		promptSnippet: "Manage scheduled tasks: enable, disable, remove, update, or cleanup",
		parameters: Type.Object({
			action: StringEnum(MANAGE_ACTIONS, { description: "Management action to perform." }),
			id: Type.Optional(Type.String({ description: "Task id or unique id prefix. Required except for cleanup." })),
			name: Type.Optional(Type.String()),
			description: Type.Optional(Type.String()),
			type: Type.Optional(StringEnum(TYPES)),
			schedule: Type.Optional(Type.String()),
			scope: Type.Optional(StringEnum(SCOPES)),
			enabled: Type.Optional(Type.Boolean()),
			maxRuns: Type.Optional(Type.Number({ minimum: 1 })),
			backoff: Type.Optional(Type.Union([Type.Object({ factor: Type.Number(), maxInterval: Type.String() }), Type.Null()])),
			expiresIn: Type.Optional(Type.Union([Type.String(), Type.Null()])),
			prompt: Type.Optional(Type.String()),
			message: Type.Optional(Type.String()),
			command: Type.Optional(Type.String()),
			timeoutMs: Type.Optional(Type.Number({ minimum: 1000 })),
			wakeOn: Type.Optional(StringEnum(WAKE_ON)),
			stopOn: Type.Optional(StringEnum(STOP_ON)),
			quiet: Type.Optional(Type.Union([Type.Boolean(), Type.Null()], { description: "null removes the override so the wakeOn-based default applies." })),
			followUpPrompt: Type.Optional(Type.String()),
			successPrompt: Type.Optional(Type.String()),
			failurePrompt: Type.Optional(Type.String()),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (params.action === "cleanup") {
				const removed = await actions.cleanup(ctx);
				return { content: [{ type: "text", text: `Cleaned up ${removed.length} scheduled task(s).` }], details: { removed } };
			}

			if (!params.id) throw new Error("id is required for this management action");
			const { action, id, ...updates } = params;
			const task = await actions.mutate(ctx, action as Exclude<typeof MANAGE_ACTIONS[number], "cleanup">, id, updates);
			const finished = action === "update" && ["fired", "failed", "cancelled"].includes(task.status)
				? `. The task is finished (${task.status}) and will not run; ${core.stepsToEnable(task)} to run it again.`
				: "";
			const silentPrompt = action === "update" && task.wakeOn === "never"
				&& (params.followUpPrompt || params.successPrompt || params.failurePrompt)
				? ". wakeOn is never, so this prompt will not wake the agent; set wakeOn too."
				: "";
			return taskResult(ctx, task, `${action} scheduled task ${task.id}${finished}${silentPrompt}`);
		},
	});
}
