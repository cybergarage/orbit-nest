import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { OfflineGmailHistory } from "../scripts/offline-gmail-history";

const scope = { botId: "bot", projectId: "project", sessionId: "session" };
const mailbox = {
	accountId: "fixture-account",
	labelId: "CI",
	notBeforeMs: 10,
};
type Source = ConstructorParameters<typeof OfflineGmailHistory>[3];
type Run = Parameters<OfflineGmailHistory["run"]>[0];
type Page = Awaited<ReturnType<Source["delta"]>>;
const message = (
	id: string,
	time: number,
	status: "failed" | "passed" = "failed",
) => ({
	messageId: id,
	threadId: "thread",
	receivedAtMs: time,
	subject: `CI: example/nest #35 ${status}`,
});
const okay = (
	historyId: string,
	headers: ReturnType<typeof message>[] = [],
	next?: string,
): Page => ({ status: "ok", headers, historyId, next });
const granted: Run["isGranted"] = (s, m) =>
	s.botId === scope.botId &&
	s.projectId === scope.projectId &&
	s.sessionId === scope.sessionId &&
	m.accountId === mailbox.accountId &&
	m.labelId === mailbox.labelId &&
	m.notBeforeMs === mailbox.notBeforeMs;
function run(options: Partial<Run> = {}): Run {
	return {
		signal: new AbortController().signal,
		isGranted: granted,
		research: async (headers) => headers.map((h) => h.messageId),
		deliver: async (items) => items.map((c) => c.sourceId),
		...options,
	};
}
function fixtures(): Source {
	return {
		delta: async () => {
			throw new Error("Unexpected delta");
		},
		anchor: async (target) => {
			assert.deepEqual(target, mailbox);
			return "100";
		},
		baseline: async (target, anchor, page) => {
			assert.deepEqual(target, mailbox);
			assert.equal(anchor, "100");
			assert.equal(page, undefined);
			return okay("109", [message("failure", 20)]);
		},
	};
}
async function withStore(body: (file: string) => Promise<void>) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nest-history-"));
	try {
		await body(path.join(dir, "events.sqlite"));
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}
const open = (file: string, source: Source, m = mailbox) =>
	new OfflineGmailHistory(file, scope, m, source, () => 100);
const complete = (published: number) => ({ status: "complete", published });
async function seed(file: string) {
	const store = open(file, fixtures());
	try {
		assert.deepEqual(await store.run(run()), complete(1));
	} finally {
		store.close();
	}
}

test("expired history falls back to a full bounded baseline and deduplicates on restart", () =>
	withStore(async (file) => {
		await seed(file);
		let stale = true;
		const calls: string[] = [];
		const source: Source = {
			delta: async (target, cursor) => {
				assert.deepEqual(target, mailbox);
				calls.push(`delta:${cursor}`);
				return stale
					? { status: "stale" }
					: okay("990", [message("pass", 40, "passed")]);
			},
			anchor: async () => {
				calls.push("anchor");
				return "530";
			},
			baseline: async (target, anchor, token) => {
				assert.deepEqual(target, mailbox);
				calls.push(`baseline:${anchor}:${token ?? ""}`);
				return token
					? okay("970", [message("pass", 40, "passed")])
					: okay("960", [message("failure", 20)], "second");
			},
		};
		const store = open(file, source);
		try {
			assert.deepEqual(await store.run(run()), complete(1));
			stale = false;
			assert.deepEqual(await store.run(run()), complete(0));
			assert.deepEqual(calls, [
				"delta:100",
				"anchor",
				"baseline:530:",
				"baseline:530:second",
				"delta:530",
			]);
			assert.deepEqual(
				store.list(granted).map((r) => r.status),
				["failed", "passed"],
			);
		} finally {
			store.close();
		}
	}));

test("incomplete, looping, and non-stale failed reads retain prior cursor and receipts", () =>
	withStore(async (file) => {
		await seed(file);
		let mode = "incomplete";
		let baselineCalls = 0;
		const seen: string[] = [];
		const store = open(file, {
			delta: async (_target, cursor) => {
				seen.push(cursor);
				return { status: mode === "unavailable" ? "unavailable" : "stale" };
			},
			anchor: async () => "530",
			baseline: async () => {
				baselineCalls++;
				if (mode === "incomplete") return { status: "incomplete" };
				return okay("530", [message("pass", 40, "passed")], "same-token");
			},
		});
		try {
			assert.deepEqual(await store.run(run()), { status: "incomplete" });
			mode = "loop";
			assert.deepEqual(await store.run(run()), { status: "incomplete" });
			mode = "unavailable";
			assert.deepEqual(await store.run(run()), { status: "unavailable" });
			assert.deepEqual(seen, ["100", "100", "100"]);
			assert.equal(baselineCalls, 3);
			assert.deepEqual(
				store.list(granted).map((r) => r.status),
				["failed"],
			);
		} finally {
			store.close();
		}
	}));

test("revocation during the baseline stops pagination and leaves recovery retryable", () =>
	withStore(async (file) => {
		await seed(file);
		let active = true;
		let readCount = 0;
		const store = open(file, {
			delta: async (_target, cursor) => {
				assert.equal(cursor, "100");
				return { status: "stale" };
			},
			anchor: async () => "530",
			baseline: async () => {
				readCount++;
				if (readCount === 1) {
					active = false;
					return okay("530", [message("pass", 40, "passed")], "never");
				}
				return okay("530", [message("pass", 40, "passed")]);
			},
		});
		try {
			const bound = run({ isGranted: (s, m) => active && granted(s, m) });
			assert.deepEqual(await store.run(bound), { status: "unavailable" });
			assert.equal(readCount, 1);
			assert.deepEqual(store.list(bound.isGranted), []);
			active = true;
			assert.deepEqual(await store.run(bound), complete(1));
			assert.deepEqual(
				store.list(bound.isGranted).map((r) => r.status),
				["failed", "passed"],
			);
		} finally {
			store.close();
		}
	}));

test("a different account, label, or time grant never inherits cursor or receipts", () =>
	withStore(async (file) => {
		await seed(file);
		for (const changed of [
			{ ...mailbox, accountId: "other-account" },
			{ ...mailbox, labelId: "other-label" },
			{ ...mailbox, notBeforeMs: 11 },
		]) {
			const seen: string[] = [];
			const store = open(
				file,
				{
					delta: async (_target, cursor) => {
						seen.push(cursor);
						return { status: "unavailable" };
					},
					anchor: async () => "750",
					baseline: async (target, cursor) => {
						assert.deepEqual(target, changed);
						assert.equal(cursor, "750");
						return okay("750");
					},
				},
				changed,
			);
			try {
				const local = run({
					isGranted: (_s, m) =>
						m === changed ||
						(m.accountId === changed.accountId &&
							m.labelId === changed.labelId &&
							m.notBeforeMs === changed.notBeforeMs),
				});
				assert.deepEqual(store.list(local.isGranted), []);
				assert.deepEqual(await store.run(local), complete(0));
				assert.deepEqual(seen, []);
			} finally {
				store.close();
			}
		}
	}));

test("a stale fallback declines older anchors and headers outside the granted time window", () =>
	withStore(async (file) => {
		await seed(file);
		let older = true;
		let baselineCalls = 0;
		const store = open(file, {
			delta: async (_target, cursor) => {
				assert.equal(cursor, "100");
				return { status: "stale" };
			},
			anchor: async () => (older ? "90" : "530"),
			baseline: async () => {
				baselineCalls++;
				return okay("530", [message("out-of-window", 9, "passed")]);
			},
		});
		try {
			assert.deepEqual(await store.run(run()), { status: "unavailable" });
			assert.equal(baselineCalls, 0);
			older = false;
			assert.deepEqual(await store.run(run()), { status: "unavailable" });
			assert.equal(baselineCalls, 1);
			assert.deepEqual(
				store.list(granted).map((r) => r.status),
				["failed"],
			);
		} finally {
			store.close();
		}
	}));
