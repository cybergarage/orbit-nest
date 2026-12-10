import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Message } from "@cybergarage/orbit/dist/core/message/message.js";
import { OfflineGmailDelivery } from "../scripts/offline-gmail-delivery";
import { offlineGmailLocalModel } from "../scripts/offline-gmail-local-model";

const scope = { botId: "bot", projectId: "project", sessionId: "session" };
const tag = "synthetic:local";
const approved = "a".repeat(64);
const replacement = "b".repeat(64);

function fixtureService() {
	const service = {
		digest: approved,
		localOnly: true,
		origin: "http://127.0.0.1:11434",
		remoteHost: undefined as string | undefined,
		unavailable: false,
		replaceAfterResearch: false,
		paths: [] as string[],
		generation: [] as string[],
	};
	const transport: typeof fetch = async (input, init) => {
		const url = new URL(String(input));
		assert.equal(url.origin, "http://127.0.0.1:11434");
		assert.equal(init?.redirect, "error");
		service.paths.push(url.pathname);
		const body: unknown = init?.body ? JSON.parse(String(init.body)) : null;
		switch (url.pathname) {
			case "/api/show":
				assert.deepEqual(body, { model: tag });
				return Response.json({ capabilities: ["completion", "tools"] });
			case "/api/tags":
				assert.equal(body, null);
				return Response.json({
					models: [
						{
							name: tag,
							model: tag,
							digest: service.digest,
							remote_host: service.remoteHost,
						},
					],
				});
			case "/api/chat": {
				const { model, messages } = body as {
					model: string;
					messages: { content: string }[];
				};
				assert.equal(model, tag);
				const data = JSON.parse(messages[0].content);
				const stage = "sourceId" in data[0] ? "deliver" : "research";
				service.generation.push(stage);
				if (stage === "research" && service.replaceAfterResearch)
					service.digest = replacement;
				return Response.json({
					model,
					created_at: "2026-12-07T00:00:00Z",
					done: true,
					message: { role: "assistant", content: '["fixture"]' },
				});
			}
			default:
				assert.fail("Unexpected transport route");
		}
	};
	return {
		service,
		local: {
			fetch: transport,
			qualify: async (signal: AbortSignal) => {
				signal.throwIfAborted();
				service.paths.push("service-evidence");
				return service.unavailable
					? null
					: {
							origin: service.origin,
							cloudDisabledByEnvironment: service.localOnly,
						};
			},
		},
	};
}

test("a same-name digest replacement before delivery cannot advance the cursor or emit a receipt", async () => {
	const tmp = await fs.mkdtemp(
		path.join(os.tmpdir(), "nest-gmail-local-gate-"),
	);
	const file = path.join(tmp, "events.sqlite");
	const { service, local } = fixtureService();
	const canRead = () => true;
	const signal = new AbortController().signal;
	const adapter = offlineGmailLocalModel(
		{ name: tag, digest: approved },
		local,
		signal,
	);
	const select = async (items: readonly unknown[]) => {
		const response = await adapter.invoke(
			[new Message("user", { content: JSON.stringify(items) })],
			{ signal },
		);
		return JSON.parse(response.content) as unknown;
	};
	const expectedCursors: (string | null)[] = [];
	const run = (store: OfflineGmailDelivery, empty = false) =>
		store.run({
			signal,
			isGranted: canRead,
			read: async (_scope, cursor) => {
				expectedCursors.push(cursor);
				return {
					complete: true,
					nextCursor: empty ? "initial" : "updated",
					fixture: JSON.stringify(
						empty
							? []
							: [
									{
										messageId: "fixture",
										threadId: "thread",
										receivedAtMs: 100,
										subject: "CI: sample/repo #42 failed",
									},
								],
					),
				};
			},
			research: select,
			deliver: select,
		});

	let store = new OfflineGmailDelivery(file, scope, () => 200);
	try {
		assert.deepEqual(await run(store, true), {
			status: "complete",
			published: 0,
		});
		service.replaceAfterResearch = true;
		assert.deepEqual(await run(store), { status: "unavailable" });
		assert.deepEqual(service.generation, ["research"]);
		assert.deepEqual(store.list(canRead), []);
		assert.deepEqual(service.paths, [
			"service-evidence",
			"/api/show",
			"/api/tags",
			"/api/chat",
			"service-evidence",
			"/api/show",
			"/api/tags",
		]);

		store.close();
		store = new OfflineGmailDelivery(file, scope, () => 200);
		service.digest = approved;
		service.replaceAfterResearch = false;
		assert.deepEqual(await run(store), { status: "complete", published: 1 });
		assert.deepEqual(await run(store), { status: "complete", published: 0 });
		assert.deepEqual(expectedCursors, [null, "initial", "initial", "updated"]);
		assert.deepEqual(service.generation, [
			"research",
			"research",
			"deliver",
			"research",
		]);
		assert.equal(store.list(canRead).length, 1);
		assert.equal(store.list(canRead)[0].sourceId, "fixture");
	} finally {
		store.close();
		await fs.rm(tmp, { recursive: true, force: true });
	}
});

test("the guarded adapter never sends a prompt on unsupported cloud status, the wrong service origin or remote model metadata", async () => {
	for (const mode of [
		"missing-status",
		"cloud-on",
		"wrong-origin",
		"wrong-digest",
		"remote",
	] as const) {
		const { service, local } = fixtureService();
		if (mode === "missing-status") service.unavailable = true;
		if (mode === "cloud-on") service.localOnly = false;
		if (mode === "wrong-origin") service.origin = "http://localhost:11434";
		if (mode === "wrong-digest") service.digest = replacement;
		if (mode === "remote") service.remoteHost = "inactive.invalid";
		const signal = new AbortController().signal;
		const adapter = offlineGmailLocalModel(
			{ name: tag, digest: approved },
			local,
			signal,
		);
		await assert.rejects(
			adapter.invoke([new Message("user", { content: "synthetic" })], {
				signal,
			}),
		);
		assert.deepEqual(service.generation, [], mode);
	}
});
