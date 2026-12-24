// Stands in for an extension that awaits something for each user prompt, such
// as a classifier. Pi reports itself idle meanwhile.
export default function slowInput(pi: any) {
	pi.on("input", async () => {
		await (globalThis as any).__schedulerTestInput?.();
		return { action: "continue" };
	});
}
