import type { ExtensionAPI, MessageRenderOptions, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { ScheduledTask } from "./types.ts";

const core = require("./scheduler-core.cjs");
const MAX_PROMPT_OUTPUT_CHARS = 18_000;

export function truncateMiddle(value: string, maxChars: number): string {
	if (value.length <= maxChars) return value;
	const head = Math.floor(maxChars * 0.35);
	const tail = maxChars - head - 80;
	return `${value.slice(0, head)}\n\n[... truncated ${value.length - head - tail} characters ...]\n\n${value.slice(-tail)}`;
}

// Command output is shown in the terminal and sent to the agent, so drop what a
// terminal would act on and keep the text. pi-tui's stripTerminalSequences does
// not fit: it knows few CSI endings and skips text until it finds one. A string
// sequence (OSC, DCS, ...) that does not end on its line only loses its introducer.
// Its body stops at the next introducer, or a long run of them takes quadratic time.
export function plainText(value: unknown): string {
	return String(value ?? "")
		.replace(/(?:\x1b[\]P_^X]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x90\x98\x9c-\x9f\n]*(?:\x07|\x1b\\|\x9c)/g, "")
		.replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, "")
		.replace(/\x1b[ -/]*[0-~]/g, "")
		// A progress bar rewrites its line with a carriage return; do not join the steps.
		.replace(/\r+\n?/g, "\n")
		.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

export function scheduledPromptHeader(task: ScheduledTask): string {
	return [
		`[Scheduled task ${task.id} fired]`,
		`Name: ${task.name ?? task.title ?? "(unnamed)"}`,
		`Action: ${task.action}`,
		`Type: ${task.type}`,
		`Schedule: ${task.schedule}`,
		// Tasks claimed for a run always have nextRun; the fallbacks cover hand-edited state.
		/* node:coverage ignore next */
		`Scheduled for: ${task.nextRun ?? task.dueAt ?? "unknown"}`,
		"",
	].join("\n");
}

export function taskCreatedText(task: ScheduledTask): string {
	const label = task.name ? ` "${task.name}"` : "";
	const next = task.nextRun ? ` next run ${new Date(task.nextRun).toLocaleString()}` : "";
	return `Scheduled ${task.action}/${task.type} task${label} ${task.id}${next}: ${core.taskSummary(task)}`;
}

function shellResultStatus(result: Record<string, unknown>): string {
	if (result.killed) {
		return result.code !== undefined && result.code !== null && result.code !== 0
			? `timed out/killed (exit ${result.code})`
			: "timed out/killed";
	}
	return `exit ${result.code ?? "unknown"}`;
}

function compactStderrPreview(stderr: string): string | undefined {
	const trimmed = stderr.trim();
	if (!trimmed) return undefined;
	const lines = trimmed.split(/\r?\n/);
	const previewLines = lines.slice(0, 3).map((line) => (line.length > 200 ? `${line.slice(0, 197)}...` : line));
	if (lines.length > 3) previewLines.push(`... (${lines.length - 3} more line${lines.length - 3 === 1 ? "" : "s"})`);
	return previewLines.join("\n");
}

export function shellResultPrompt(
	task: ScheduledTask,
	result: Record<string, any>,
	instruction: string,
	sessionCwd?: string,
): string {
	const name = task.name || task.title;
	// The stored shell result always holds string output.
	const stdout = truncateMiddle(result.stdout, MAX_PROMPT_OUTPUT_CHARS);
	const stderr = truncateMiddle(result.stderr, MAX_PROMPT_OUTPUT_CHARS);
	const header = name ? `[Scheduled task ${task.id}] ${name}` : `[Scheduled task ${task.id}]`;
	const lines = [header, `Command: ${task.command}`];

	if (result.cwd && sessionCwd && result.cwd !== sessionCwd) {
		lines.push(`CWD: ${result.cwd}`);
	}
	if (result.code !== 0 && result.code !== undefined && result.code !== null) {
		lines.push(`Exit code: ${result.code}`);
	} else if (result.code !== 0 && !result.killed) {
		lines.push("Exit code: unknown");
	}
	if (result.killed) {
		lines.push("Timed out/killed: true");
	}

	if (stdout.trim().length > 0) {
		lines.push("", "STDOUT:", "```", stdout, "```");
	}
	if (stderr.trim().length > 0) {
		lines.push("", "STDERR:", "```", stderr, "```");
	}

	lines.push("", "Follow-up instruction:", instruction);
	return lines.join("\n");
}

export function shellWakeDetails(task: ScheduledTask, result: Record<string, any>, instruction: string): Record<string, any> {
	const details: Record<string, any> = {
		kind: "shell-wake",
		taskId: task.id,
		label: taskLabel(task),
		code: result.code,
		killed: Boolean(result.killed),
		instruction,
	};
	const stderrPreview = compactStderrPreview(result.stderr);
	if (stderrPreview) details.stderrPreview = stderrPreview;
	return details;
}

function renderShellWakeMessage(
	message: { content: unknown; details?: Record<string, unknown> },
	options: MessageRenderOptions,
	theme: Theme,
): Text {
	// Only called for messages whose details mark them as shell wakes.
	const details = message.details!;
	const badge = theme.fg("accent", theme.bold("scheduled"));
	const content = plainText(message.content);

	if (options?.expanded) {
		return new Text(`${badge} ${content}`, 0, 0);
	}

	const label = plainText(details.label || details.taskId || "shell");
	const failed = Boolean(details.killed) || details.code !== 0;
	const statusText = plainText(shellResultStatus(details));
	const status = failed ? theme.fg("error", statusText) : theme.fg("muted", statusText);
	const hint = typeof options?.keyHint === "function"
		? ` ${theme.fg("dim", `(${options.keyHint("app.tools.expand", "to expand")})`)}`
		: "";
	const lines = [`${badge} ${label} ${theme.fg("dim", "·")} ${status}${hint}`];

	if (details.stderrPreview) {
		const stderrLabel = theme.fg(failed ? "error" : "warning", "stderr:");
		const indented = plainText(details.stderrPreview).split("\n").map((line) => `  ${line}`).join("\n");
		lines.push(`${stderrLabel}\n${indented}`);
	}

	if (details.instruction) {
		lines.push(plainText(details.instruction));
	}

	return new Text(lines.join("\n"), 0, 0);
}

export function shellFinishedText(taskId: string, result: Record<string, any>, task: ScheduledTask): string {
	return `🖥️ Scheduled command ${taskId} finished with exit code ${result.code}: ${core.taskSummary(task)}`;
}

export function taskLabel(task: ScheduledTask): string {
	return task.name || task.title || task.id;
}

export function cancellationMessage(task: ScheduledTask): string {
	const stopping = task.runOwner?.stopRequested === true ? " (stop requested for the running shell command)" : "";
	return `Cancelled scheduled task ${task.id}${stopping}`;
}

export function registerMessageRenderer(pi: ExtensionAPI): void {
	pi.registerMessageRenderer<Record<string, unknown>>("scheduled-task", (message, options, theme) => {
		if (message.details?.kind === "shell-wake") {
			return renderShellWakeMessage(message, options, theme);
		}
		let text = `${theme.fg("accent", theme.bold("scheduled"))} ${plainText(message.content)}`;
		// These only link the message to its run.
		const details = JSON.stringify(message.details ?? {}, (key, value) =>
			["attemptId", "runAttemptId", "runOwner"].includes(key) ? undefined
				: typeof value === "string" ? plainText(value) : value, 2);
		if (options.expanded && details !== "{}") text += `\n${theme.fg("dim", details)}`;
		return new Text(text, 0, 0);
	});
}
