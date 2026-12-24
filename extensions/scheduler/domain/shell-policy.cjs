const { createHash } = require("node:crypto");
const { compactSpaces } = require("./text.cjs");
const { normalizeWakeOn } = require("./task-validation.cjs");

function shellResultOk(result) {
	if (typeof result?.ok === "boolean") return result.ok;
	if (typeof result?.code === "number") return result.code === 0 && result.killed !== true;
	return true;
}

// Hash the complete command result before any UI/state output truncation. JSON
// framing keeps stdout/stderr and status values unambiguous.
function shellResultFingerprint(result) {
	if (typeof result?.wakeOnChangeFingerprint === "string") return result.wakeOnChangeFingerprint;
	return createHash("sha256")
		.update(JSON.stringify([
			String(result?.stdout ?? ""),
			String(result?.stderr ?? ""),
			result?.code ?? null,
			Boolean(result?.killed),
		]))
		.digest("hex");
}

function hasShellFollowUpPrompt(task) {
	return Boolean(task.followUpPrompt || task.successPrompt || task.failurePrompt);
}

function isShellTaskQuiet(task) {
	if (typeof task.quiet === "boolean") return task.quiet;
	// A one-shot reports once, so its notice cannot pile up; keep it unless asked.
	if (task.type === "once") return false;
	return normalizeWakeOn(task.wakeOn, hasShellFollowUpPrompt(task)) !== "always";
}

// For a quiet run that does not wake the agent: a UI-only notice when the
// outcome differs from the last run that finished, so a watch that breaks or
// recovers stays visible without adding anything to the session.
function quietShellOutcomeNotice(task, result) {
	const failed = result?.ok === false;
	const previous = (task.history ?? []).findLast((run) => run.outcome?.status === "success" || run.outcome?.status === "error");
	const previousFailed = previous ? previous.outcome.status === "error" : false;
	if (failed === previousFailed) return undefined;
	const label = task.name || task.title || task.id;
	if (!failed) return { level: "info", message: `Scheduled command ${label} is passing again: ${compactSpaces(task.command)}` };
	const how = result.killed === true ? "timed out/killed"
		: Number.isSafeInteger(result.code) ? `exit code ${result.code}` : "no exit code";
	return {
		level: task.wakeOn === "success" ? "info" : "warning",
		message: `Scheduled command ${label} started failing (${how}): ${compactSpaces(task.command)}`,
	};
}

function shouldWakeForShellResult(task, result) {
	if (!hasShellFollowUpPrompt(task) && !task.wakeOn) return false;
	const wakeOn = normalizeWakeOn(task.wakeOn, hasShellFollowUpPrompt(task));
	const ok = shellResultOk(result);
	if (wakeOn === "never") return false;
	if (wakeOn === "always") return true;
	if (wakeOn === "success") return ok;
	if (wakeOn === "failure") return !ok;
	// normalizeWakeOn only returns the policies above and "change".
	const fingerprint = shellResultFingerprint(result);
	const key = `${task.command ?? ""}\0${task.cwd ?? result.cwd ?? ""}`;
	return task.wakeOnChangeKey === key && task.lastResultFingerprint !== undefined
		&& task.lastResultFingerprint !== fingerprint;
}

function shouldWakeForInterruptedShell(task) {
	// No command result was obtained; in particular this cannot establish a change.
	return task.wakeOn !== "change" && shouldWakeForShellResult(task, { ok: false });
}

function selectShellFollowUpPrompt(task, result) {
	const ok = shellResultOk(result);
	if (ok && task.successPrompt) return task.successPrompt;
	if (!ok && task.failurePrompt) return task.failurePrompt;
	if (task.followUpPrompt) return task.followUpPrompt;
	if (task.wakeOn && task.wakeOn !== "never") return "Review this scheduled shell command result and decide next steps.";
	return undefined;
}

module.exports = {
	shellResultOk,
	shellResultFingerprint,
	hasShellFollowUpPrompt,
	isShellTaskQuiet,
	quietShellOutcomeNotice,
	shouldWakeForShellResult,
	shouldWakeForInterruptedShell,
	selectShellFollowUpPrompt,
};
