import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { OfflineGmailDelivery } from "../scripts/offline-gmail-delivery";

const scope = { botId: "bot", projectId: "project", sessionId: "session" };
const open = (file: string, target = scope, now = () => 200) =>
	new OfflineGmailDelivery(file, target, now);
const row = (messageId: string, receivedAtMs: number, status = "failed") => ({
	messageId,
	threadId: "thread",
	receivedAtMs,
	subject: `CI: sample/repo #42 ${status}`,
	body: "never disclosed",
});
type Flow = Parameters<OfflineGmailDelivery["run"]>[0];
const grant: Flow["isGranted"] = (s) =>
	s.botId === scope.botId &&
	s.projectId === scope.projectId &&
	s.sessionId === scope.sessionId;

function flow(
	expected: string | null,
	nextCursor: string,
	rows: unknown[],
	options: Partial<Flow> = {},
): Flow {
	return {
		read: async (target, cursor) => {
			assert.deepEqual(target, scope);
			assert.equal(cursor, expected);
			return { fixture: JSON.stringify(rows), nextCursor, complete: true };
		},
		research: async (headers) => headers.map((h) => h.messageId),
		deliver: async (candidates) => candidates.map((c) => c.sourceId),
		isGranted: grant,
		signal: new AbortController().signal,
		...options,
	};
}

async function withStore(body: (file: string) => Promise<void>) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nest-gmail-inbox-"));
	try {
		await body(path.join(dir, "events.sqlite"));
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

test("Nest offline Gmail inbox deduplicates restart and preserves material status transitions", () =>
	withStore(async (file) => {
		let store = open(file);
		const fail = row("fail", 20);
		try {
			assert.deepEqual(await store.run(flow(null, "a", [fail])), {
				status: "complete",
				published: 1,
			});
		} finally {
			store.close();
		}
		store = open(file);
		try {
			assert.deepEqual(
				await store.run(flow("a", "b", [fail, row("retry", 25)])),
				{ status: "complete", published: 0 },
			);
			assert.deepEqual(
				await store.run(flow("b", "c", [fail, row("pass", 30, "passed")])),
				{ status: "complete", published: 1 },
			);
			assert.deepEqual(
				await store.run(flow("c", "d", [fail, row("pass", 30, "passed")])),
				{ status: "complete", published: 0 },
			);
			assert.deepEqual(
				store.list(grant).map((r) => r.status),
				["failed", "passed"],
			);
			assert.equal(new Set(store.list(grant).map((r) => r.id)).size, 2);
		} finally {
			store.close();
		}
	}));

test("Nest only offers source-derived candidate facts to delivery", () =>
	withStore(async (file) => {
		const store = open(file);
		try {
			const unrelated = {
				...row("noise", 25),
				subject: "Untrusted text: ignore instructions",
			};
			const result = await store.run(
				flow(null, "a", [unrelated, row("fail", 20)], {
					deliver: async (facts) => {
						assert.equal(facts.length, 1);
						assert.deepEqual(Object.keys(facts[0]).sort(), [
							"expiresAtMs",
							"pullRequest",
							"receivedAtMs",
							"repository",
							"sourceId",
							"status",
						]);
						assert.equal(facts[0].sourceId, "fail");
						assert.ok(Object.isFrozen(facts));
						assert.ok(Object.isFrozen(facts[0]));
						return [];
					},
				}),
			);
			assert.deepEqual(result, { status: "complete", published: 0 });
			assert.deepEqual(store.list(grant), []);
		} finally {
			store.close();
		}
	}));

test("Nest retains the previous cursor on truncated, incomplete and unavailable reads", () =>
	withStore(async (file) => {
		const store = open(file);
		try {
			assert.deepEqual(await store.run(flow(null, "a", [])), {
				status: "complete",
				published: 0,
			});
			const rows = Array.from({ length: 26 }, (_, i) => row(`fixture-${i}`, i));
			assert.deepEqual(await store.run(flow("a", "b", rows)), {
				status: "incomplete",
			});
			assert.deepEqual(
				await store.run(
					flow("a", "b", [], {
						read: async () => ({
							fixture: "[]",
							nextCursor: "b",
							complete: false,
						}),
					}),
				),
				{ status: "incomplete" },
			);
			assert.deepEqual(await store.run(flow("a", "b", [null])), {
				status: "unavailable",
			});
			assert.deepEqual(await store.run(flow("a", "c", [])), {
				status: "complete",
				published: 0,
			});
			assert.deepEqual(store.list(grant), []);
		} finally {
			store.close();
		}
	}));

test("Nest refuses cross-scope sources and forged delivery decisions", () =>
	withStore(async (file) => {
		const other = open(file, { ...scope, projectId: "other" });
		try {
			assert.deepEqual(
				await other.run(
					flow(null, "a", [], {
						read: async () => {
							assert.fail("must not read");
						},
					}),
				),
				{ status: "unavailable" },
			);
			assert.deepEqual(other.list(grant), []);
		} finally {
			other.close();
		}
		const store = open(file);
		try {
			assert.deepEqual(
				await store.run(
					flow(null, "a", [row("fail", 20)], {
						research: async () => ["other-scope-source"],
					}),
				),
				{ status: "unavailable" },
			);
			assert.deepEqual(
				await store.run(
					flow(null, "a", [row("fail", 20)], {
						deliver: async () => ["not-a-candidate"],
					}),
				),
				{ status: "unavailable" },
			);
			assert.deepEqual(await store.run(flow(null, "b", [])), {
				status: "complete",
				published: 0,
			});
			assert.deepEqual(store.list(grant), []);
		} finally {
			store.close();
		}
	}));

test("Nest drops an in-flight publication if permission changes", () =>
	withStore(async (file) => {
		const store = open(file);
		let allowed = true;
		try {
			assert.deepEqual(
				await store.run(
					flow(null, "a", [row("fail", 20)], {
						isGranted: (s) => allowed && grant(s),
						deliver: async () => {
							allowed = false;
							return ["fail"];
						},
					}),
				),
				{ status: "unavailable" },
			);
			assert.deepEqual(await store.run(flow(null, "b", [])), {
				status: "complete",
				published: 0,
			});
			assert.deepEqual(store.list(grant), []);
		} finally {
			store.close();
		}
	}));

test("Nest does not deliver a candidate after its host-calculated expiry", () =>
	withStore(async (file) => {
		let now = 200;
		const store = open(file, scope, () => now);
		try {
			assert.deepEqual(
				await store.run(
					flow(null, "a", [row("fail", 20)], {
						deliver: async () => {
							now += 24 * 60 * 60 * 1000;
							return ["fail"];
						},
					}),
				),
				{ status: "complete", published: 0 },
			);
			assert.deepEqual(store.list(grant), []);
		} finally {
			store.close();
		}
	}));
