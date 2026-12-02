import { OfflineGmailDelivery } from "./offline-gmail-delivery";
import type { OfflineGmailScope } from "./offline-gmail-tool";

const historyId = /^[1-9][0-9]{0,19}$/;
const identifier = /^[A-Za-z0-9_-]{1,128}$/;
const maxPages = 5;
const maxHeaders = 25;

type Mailbox = Readonly<{
	accountId: string;
	labelId: string;
	notBeforeMs: number;
}>;
type Header = {
	messageId: string;
	threadId: string;
	receivedAtMs: number;
	subject: string;
};
type Page =
	| { status: "stale" | "incomplete" | "unavailable" }
	| {
			status: "ok";
			headers: readonly Header[];
			next?: string;
			historyId: string;
	  };
type Source = {
	delta: (
		mailbox: Mailbox,
		startHistoryId: string,
		page: string | undefined,
	) => Promise<Page>;
	anchor: (mailbox: Mailbox) => Promise<string>;
	baseline: (
		mailbox: Mailbox,
		anchorHistoryId: string,
		page: string | undefined,
	) => Promise<Page>;
};
type DeliveryRun = Parameters<OfflineGmailDelivery["run"]>[0];
type Run = Omit<DeliveryRun, "read" | "isGranted"> & {
	isGranted: (scope: OfflineGmailScope, mailbox: Mailbox) => boolean;
};
type Outcome = Awaited<ReturnType<OfflineGmailDelivery["run"]>>;
type Scan =
	| { fixture: string; nextCursor: string; complete: true }
	| { fixture: ""; nextCursor: ""; complete: false };
type ScanResult = Scan | { stale: true };
const incomplete: Scan = { fixture: "", nextCursor: "", complete: false };

function validHistoryId(id: string): string {
	if (!historyId.test(id)) throw new Error("Invalid synthetic history ID");
	return id;
}

function appendHeaders(
	target: Map<string, Header>,
	headers: readonly Header[],
	mailbox: Mailbox,
): boolean {
	if (headers.length > maxHeaders) return false;
	for (const header of headers) {
		// Explicit projection: a synthetic source cannot leak extra properties.
		const projected = {
			messageId: header.messageId,
			threadId: header.threadId,
			receivedAtMs: header.receivedAtMs,
			subject: header.subject,
		};
		if (projected.receivedAtMs < mailbox.notBeforeMs)
			throw new Error("Header outside the fixed time boundary");
		const previous = target.get(projected.messageId);
		if (previous && JSON.stringify(previous) !== JSON.stringify(projected))
			throw new Error("Conflicting history projection");
		target.set(projected.messageId, projected);
	}
	return target.size <= maxHeaders;
}

async function scanPages(
	read: (page: string | undefined) => Promise<Page>,
	mailbox: Mailbox,
	start: string,
	mode: "delta" | "baseline",
): Promise<ScanResult> {
	const headers = new Map<string, Header>();
	const seen = new Set<string>();
	let token: string | undefined;
	for (let page = 0; page < maxPages; page++) {
		const response = await read(token);
		if (response.status === "stale" && mode === "delta") return { stale: true };
		if (response.status === "incomplete") return incomplete;
		if (response.status !== "ok")
			throw new Error("Synthetic history unavailable");
		const current = validHistoryId(response.historyId);
		if (BigInt(current) < BigInt(start))
			throw new Error("History moved backwards");
		if (!appendHeaders(headers, response.headers, mailbox)) return incomplete;
		if (!response.next) {
			return {
				fixture: JSON.stringify([...headers.values()]),
				nextCursor: mode === "baseline" ? start : current,
				complete: true,
			};
		}
		if (!identifier.test(response.next) || seen.has(response.next))
			return incomplete;
		seen.add(response.next);
		token = response.next;
	}
	return incomplete;
}

/** Manual synthetic history qualification. No Gmail client, credentials, or schedule. */
export class OfflineGmailHistory {
	private readonly mailbox: Mailbox;
	private readonly delivery: OfflineGmailDelivery;
	constructor(
		file: string,
		scope: OfflineGmailScope,
		mailbox: Mailbox,
		private readonly source: Source,
		clock: () => number = Date.now,
	) {
		if (
			!identifier.test(mailbox.accountId) ||
			!identifier.test(mailbox.labelId) ||
			!Number.isSafeInteger(mailbox.notBeforeMs) ||
			mailbox.notBeforeMs < 0
		)
			throw new Error("Invalid synthetic mailbox scope");
		this.mailbox = Object.freeze({
			accountId: mailbox.accountId,
			labelId: mailbox.labelId,
			notBeforeMs: mailbox.notBeforeMs,
		});
		this.delivery = new OfflineGmailDelivery(
			file,
			scope,
			clock,
			JSON.stringify(this.mailbox),
		);
	}

	run(run: Run): Promise<Outcome> {
		const isGranted = (scope: OfflineGmailScope) =>
			run.isGranted(scope, this.mailbox);
		return this.delivery.run({
			...run,
			isGranted,
			read: (scope, cursor) =>
				this.read(cursor, () => !run.signal.aborted && isGranted(scope)),
		});
	}

	list(isGranted: Run["isGranted"]) {
		return this.delivery.list((scope) => isGranted(scope, this.mailbox));
	}

	private async read(
		cursor: string | null,
		granted: () => boolean,
	): Promise<Scan> {
		async function guarded<T>(resolve: () => Promise<T>): Promise<T> {
			if (!granted()) throw new Error("History grant unavailable");
			const result = await resolve();
			if (!granted()) throw new Error("History grant unavailable");
			return result;
		}
		if (cursor !== null) {
			const from = validHistoryId(cursor);
			const delta = await scanPages(
				(token) => guarded(() => this.source.delta(this.mailbox, from, token)),
				this.mailbox,
				from,
				"delta",
			);
			if (!("stale" in delta)) return delta;
		}
		// Anchor before enumerating; later history must replay concurrent changes.
		const anchor = validHistoryId(
			await guarded(() => this.source.anchor(this.mailbox)),
		);
		if (cursor !== null && BigInt(anchor) <= BigInt(cursor))
			throw new Error("Stale history did not acquire a newer anchor");
		const baseline = await scanPages(
			(token) =>
				guarded(() => this.source.baseline(this.mailbox, anchor, token)),
			this.mailbox,
			anchor,
			"baseline",
		);
		if ("stale" in baseline) throw new Error("Unexpected stale baseline");
		return baseline;
	}

	close() {
		this.delivery.close();
	}
}
