import { createHash } from "node:crypto";
import { EventStore } from "@cybergarage/orbit/dist/core/execution/event-store.js";
import {
	type OfflineGmailScope,
	runOfflineGmailCli,
} from "./offline-gmail-tool";

const identifier = /^[A-Za-z0-9_-]{1,128}$/;
const ciSubject =
	/^CI: ([A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}) #(\d{1,12}) (failed|passed)$/;
const maxReceipts = 1_000;
const maxAgeMs = 24 * 60 * 60 * 1_000;
type Status = "failed" | "passed";
type Header = Readonly<{
	messageId: string;
	threadId: string;
	receivedAtMs: number;
	subject: string;
}>;
type Candidate = Readonly<{
	sourceId: string;
	repository: string;
	pullRequest: number;
	status: Status;
	receivedAtMs: number;
	expiresAtMs: number;
}>;
type Receipt = Candidate & { id: string };
type Ledger = {
	cursor: string | null;
	latest: Record<string, Candidate>;
	inbox: Receipt[];
};
type Run = {
	read: (
		scope: OfflineGmailScope,
		cursor: string | null,
	) => Promise<{ fixture: string; nextCursor: string; complete: boolean }>;
	research: (headers: readonly Header[]) => Promise<unknown>;
	deliver: (candidates: readonly Candidate[]) => Promise<unknown>;
	isGranted: (scope: OfflineGmailScope) => boolean;
	signal: AbortSignal;
};
type Outcome =
	| { status: "complete"; published: number }
	| { status: "incomplete" | "unavailable" };

function ids(value: unknown, limit: number): string[] {
	if (
		!Array.isArray(value) ||
		value.length > limit ||
		!value.every((v) => typeof v === "string" && identifier.test(v)) ||
		new Set(value).size !== value.length
	) {
		throw new Error("Invalid Gmail proposal");
	}
	return value;
}

function candidateFrom(header: Header, now: number): Candidate | undefined {
	const match = ciSubject.exec(header.subject);
	const expiresAtMs = header.receivedAtMs + maxAgeMs;
	if (!match || header.receivedAtMs > now || expiresAtMs <= now) return;
	const [, repo, pr, status] = match;
	return Object.freeze({
		sourceId: header.messageId,
		repository: repo.toLowerCase(),
		pullRequest: Number(pr),
		status: status === "failed" ? "failed" : "passed",
		receivedAtMs: header.receivedAtMs,
		expiresAtMs,
	});
}

const semanticKey = (c: Candidate) => `${c.repository}#${c.pullRequest}`;
function newest(candidates: Candidate[]): Candidate[] {
	const byKey = new Map<string, Candidate>();
	for (const c of candidates) {
		const key = semanticKey(c);
		const prior = byKey.get(key);
		if (prior?.receivedAtMs === c.receivedAtMs && prior.status !== c.status)
			throw new Error("Ambiguous CI status");
		if (!prior || prior.receivedAtMs < c.receivedAtMs) byKey.set(key, c);
	}
	return [...byKey.values()];
}

/** Offline test inbox only, separate from the application Inbox and OAuth. */
export class OfflineGmailDelivery {
	private readonly events: EventStore;
	private readonly scope: OfflineGmailScope;
	private readonly key: string;

	constructor(
		file: string,
		scope: OfflineGmailScope,
		private readonly clock: () => number = Date.now,
		/** Fixed host mailbox partition; never a model argument. */
		mailboxKey?: string,
	) {
		this.scope = Object.freeze({
			botId: scope.botId,
			projectId: scope.projectId,
			sessionId: scope.sessionId,
		});
		this.key = createHash("sha256")
			.update(
				JSON.stringify(
					mailboxKey === undefined ? this.scope : [this.scope, mailboxKey],
				),
			)
			.digest("hex");
		this.events = new EventStore(file);
	}

	private ledger(data: Record<string, unknown>): Ledger {
		return (
			(data[this.key] as Ledger | undefined) ?? {
				cursor: null,
				latest: {},
				inbox: [],
			}
		);
	}

	list(isGranted: Run["isGranted"]): readonly Receipt[] {
		return isGranted(this.scope)
			? this.ledger(this.events.snapshot().data).inbox
			: [];
	}

	async run(run: Run): Promise<Outcome> {
		const assertGrant = () => {
			if (run.signal.aborted || !run.isGranted(this.scope))
				throw new Error("Gmail grant is unavailable");
		};
		try {
			assertGrant();
			const before = this.ledger(this.events.snapshot().data);
			const read = await run.read(this.scope, before.cursor);
			assertGrant();
			if (!read.complete) return { status: "incomplete" };
			if (
				!identifier.test(read.nextCursor) ||
				Buffer.byteLength(read.fixture) > 256 * 1024
			)
				return { status: "unavailable" };
			const raw = await runOfflineGmailCli(read.fixture, run.signal);
			assertGrant();
			// The fixed CLI is the trusted schema normalizer, not the mail contents.
			const projection = JSON.parse(raw) as {
				truncated: boolean;
				messages: Header[];
			};
			if (projection.truncated) return { status: "incomplete" };
			const headers = Object.freeze(
				projection.messages.map((h) => Object.freeze(h)),
			);
			const nomination = headers.length ? await run.research(headers) : [];
			assertGrant();
			const byId = new Map(headers.map((header) => [header.messageId, header]));
			const now = this.clock();
			const facts = ids(nomination, headers.length).flatMap((id) => {
				const source = byId.get(id);
				if (!source) throw new Error("Gmail source outside this read");
				const fact = candidateFrom(source, now);
				return fact ? [fact] : [];
			});
			const observations = newest(facts).filter((c) => {
				const prior = before.latest[semanticKey(c)];
				return !prior || prior.receivedAtMs < c.receivedAtMs;
			});
			const candidates = observations.filter(
				(c) => before.latest[semanticKey(c)]?.status !== c.status,
			);
			const decision = candidates.length
				? await run.deliver(Object.freeze(candidates))
				: [];
			assertGrant();
			const accepted = new Set(ids(decision, candidates.length));
			if (
				[...accepted].some((id) => !candidates.some((c) => c.sourceId === id))
			)
				throw new Error("Gmail notification was not proposed");
			const published = candidates.filter(
				(c) => accepted.has(c.sourceId) && c.expiresAtMs > this.clock(),
			);
			this.events.transact((state) => {
				assertGrant();
				const current = this.ledger(state.data);
				if (JSON.stringify(current) !== JSON.stringify(before))
					throw new Error(
						"Gmail scan state changed; retry from current cursor",
					);
				if (current.inbox.length + published.length > maxReceipts)
					throw new Error("Test inbox capacity reached");
				for (const c of observations) current.latest[semanticKey(c)] = c;
				if (Object.keys(current.latest).length > maxReceipts)
					throw new Error("Test observation capacity reached");
				current.inbox.push(
					...published.map((c) => ({
						...c,
						id: createHash("sha256")
							.update(JSON.stringify([this.key, c]))
							.digest("hex"),
					})),
				);
				current.cursor = read.nextCursor;
				state.data[this.key] = current;
			});
			return { status: "complete", published: published.length };
		} catch {
			return { status: "unavailable" };
		}
	}

	close(): void {
		this.events.close();
	}
}
