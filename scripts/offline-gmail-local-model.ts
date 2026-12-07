import { projectModel } from "../src/project-model";

const origin = "http://127.0.0.1:11434";
const chat = `${origin}/api/chat`;
const tagName =
	/^[a-z0-9][a-z0-9_.-]*(?:\/[a-z0-9][a-z0-9_.-]*)?:[a-z0-9][a-z0-9_.-]*$/;
const sha256 = /^(?:sha256:)?([a-f0-9]{64})$/;
const budget = 256 * 1024;
type LocalService = Readonly<{
	fetch: typeof fetch;
	/** Host-owned check for the same local service instance used by fetch. */
	qualify: (signal: AbortSignal) => Promise<{
		origin: string;
		cloudDisabledByEnvironment: boolean;
	} | null>;
}>;
const unavailable = () =>
	new Error("Offline Gmail local model is not qualified");
const record = (input: unknown): Record<string, unknown> =>
	typeof input === "object" && input !== null && !Array.isArray(input)
		? (input as Record<string, unknown>)
		: {};
const remote = (model: Record<string, unknown>) =>
	[model.remote_host, model.remote_model].some(
		(value) => value !== undefined && value !== "",
	);

async function metadata(response: Response): Promise<Record<string, unknown>> {
	if (!response.ok || response.redirected || !response.body)
		throw unavailable();
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let bytes = 0;
	let payload = "";
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) break;
			bytes += chunk.value.length;
			if (bytes > budget) throw unavailable();
			payload += decoder.decode(chunk.value, { stream: true });
		}
		return record(JSON.parse(payload + decoder.decode()));
	} finally {
		await reader.cancel();
	}
}

/**
 * Dry-run proof only. A trusted host supplies service evidence, injects its loopback transport, and pins a
 * previously approved tag and digest. Never use a value from a mail or model.
 * Recheck immediately before forwarding each generation, not just at startup.
 */
export function offlineGmailLocalModel(
	approval: Readonly<{ name: string; digest: string }>,
	{ fetch: transport, qualify }: LocalService,
	signal: AbortSignal,
): ReturnType<typeof projectModel> {
	const { name } = approval;
	const digest = sha256.exec(approval.digest)?.[1];
	if (
		!tagName.test(name) ||
		name.length > 200 ||
		name.endsWith("cloud") ||
		!digest
	)
		throw unavailable();

	return projectModel(name, async (input, init) => {
		if (
			String(input) !== chat ||
			init?.method?.toUpperCase() !== "POST" ||
			typeof init.body !== "string" ||
			record(JSON.parse(init.body)).model !== name
		)
			throw unavailable();
		const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
		const check = async (path: string, options?: RequestInit) =>
			metadata(
				await transport(origin + path, {
					...options,
					signal: probeSignal,
					redirect: "error",
				}),
			);

		// Require evidence for the service actually used by the transport.
		// The desktop UI's internal cloud-status API is not a daemon API.
		const service = await qualify(probeSignal);
		if (
			service?.origin !== origin ||
			service.cloudDisabledByEnvironment !== true
		)
			throw unavailable();

		const detail = await check("/api/show", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: name }),
		});
		if (
			remote(detail) ||
			!Array.isArray(detail.capabilities) ||
			!detail.capabilities.includes("completion") ||
			!detail.capabilities.includes("tools")
		)
			throw unavailable();

		const { models } = await check("/api/tags");
		if (!Array.isArray(models)) throw unavailable();
		const matches = models
			.map(record)
			.filter((m) => m.name === name || m.model === name);
		const [model] = matches;
		if (
			matches.length !== 1 ||
			model.name !== name ||
			(model.model !== undefined && model.model !== name) ||
			remote(model) ||
			typeof model.digest !== "string" ||
			sha256.exec(model.digest)?.[1] !== digest
		)
			throw unavailable();

		probeSignal.throwIfAborted();
		return transport(chat, { ...init, signal, redirect: "error" });
	});
}
