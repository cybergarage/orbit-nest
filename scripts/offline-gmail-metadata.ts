/** Offline contract for a host-owned, already account-bound Gmail client. */
type Metadata = {
	id: string;
	threadId: string;
	labelIds: readonly string[];
	internalDate: string;
	payload?: { headers?: readonly { name: string; value: string }[] };
};

type Host = {
	list: (args: {
		labelIds: readonly [string];
		maxResults: number;
		pageToken?: string;
	}) => Promise<{
		messages?: readonly { id: string }[];
		nextPageToken?: string;
	}>;
	get: (
		id: string,
		args: {
			format: "metadata";
			metadataHeaders: readonly ["Subject"];
			fields: "id,threadId,labelIds,internalDate,payload(headers)";
		},
	) => Promise<Metadata>;
};

type Header = {
	messageId: string;
	threadId: string;
	receivedAtMs: number;
	subject: string;
};

const maxPages = 5;
const maxReads = 25;
const idPattern = /^[A-Za-z0-9_-]{1,128}$/;
const incomplete = { status: "incomplete" } as const;

/** No network or credentials here. The grant is rechecked around each host call. */
export async function qualifyGmailMetadata(
	host: Host,
	scope: Readonly<{ labelId: string; notBeforeMs: number; beforeMs: number }>,
	isGranted: () => boolean,
): Promise<
	{ status: "complete"; headers: readonly Header[] } | typeof incomplete
> {
	const { labelId, notBeforeMs, beforeMs } = scope;
	if (
		!idPattern.test(labelId) ||
		!Number.isSafeInteger(notBeforeMs) ||
		!Number.isSafeInteger(beforeMs) ||
		notBeforeMs < 0 ||
		notBeforeMs >= beforeMs
	)
		return incomplete;
	const headers: Header[] = [];
	const seenIDs = new Set<string>();
	const pageTokens = new Set<string>();
	let pageToken: string | undefined;
	try {
		for (let page = 0; page < maxPages; page++) {
			if (!isGranted()) return incomplete;
			const result = await host.list({
				labelIds: [labelId],
				maxResults: maxReads,
				pageToken,
			});
			if (!isGranted()) return incomplete;
			const ids = result.messages ?? [];
			if (ids.length > maxReads) return incomplete;
			for (const { id } of ids) {
				if (!idPattern.test(id)) return incomplete;
				if (seenIDs.has(id)) continue;
				if (seenIDs.size === maxReads || !isGranted()) return incomplete;
				seenIDs.add(id);
				const message = await host.get(id, {
					format: "metadata",
					metadataHeaders: ["Subject"],
					fields: "id,threadId,labelIds,internalDate,payload(headers)",
				});
				if (
					!isGranted() ||
					message.id !== id ||
					!idPattern.test(message.threadId)
				)
					return incomplete;
				if (!Array.isArray(message.labelIds)) return incomplete;
				if (!message.labelIds.includes(labelId)) continue;
				const receivedAtMs = Number(message.internalDate);
				if (
					!/^\d+$/.test(message.internalDate) ||
					!Number.isSafeInteger(receivedAtMs)
				)
					return incomplete;
				if (receivedAtMs < notBeforeMs || receivedAtMs >= beforeMs) continue;
				const subject =
					message.payload?.headers?.find(
						(h) => h.name.toLowerCase() === "subject",
					)?.value ?? "";
				headers.push({
					messageId: id,
					threadId: message.threadId,
					receivedAtMs,
					subject: subject.replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 200),
				});
			}
			pageToken = result.nextPageToken;
			if (pageToken === undefined) return { status: "complete", headers };
			if (!pageToken || pageTokens.has(pageToken)) return incomplete;
			pageTokens.add(pageToken);
		}
	} catch {
		// Provider errors must not become an empty successful scan or leak details.
		return incomplete;
	}
	return incomplete;
}
