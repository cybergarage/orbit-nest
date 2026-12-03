import assert from "node:assert/strict";
import test from "node:test";
import { qualifyGmailMetadata } from "../scripts/offline-gmail-metadata";

type Host = Parameters<typeof qualifyGmailMetadata>[0];
const scope = { labelId: "fixture", notBeforeMs: 10, beforeMs: 30 };
const allow = () => true;
const incomplete = { status: "incomplete" };
const msg = (id: string, time = "20", labels = ["fixture"]) => ({
	id,
	threadId: "thread",
	labelIds: labels,
	internalDate: time,
	payload: {
		headers: [
			{ name: "subject", value: "CI\n update" },
			{ name: "From", value: "omitted" },
		],
	},
	snippet: "never returned",
});

test("walks tokens and rechecks current label and time before header projection", async () => {
	const reads: string[] = [];
	const host: Host = {
		list: async ({ pageToken, ...args }) => {
			assert.deepEqual(args, { labelIds: ["fixture"], maxResults: 25 });
			return pageToken
				? {
						messages: [
							{ id: "kept" },
							{ id: "old" },
							{ id: "boundary" },
							{ id: "added" },
						],
					}
				: {
						messages: [{ id: "kept" }, { id: "removed" }],
						nextPageToken: "opaque+/=token",
					};
		},
		get: async (id, args) => {
			assert.deepEqual(args, {
				format: "metadata",
				metadataHeaders: ["Subject"],
				fields: "id,threadId,labelIds,internalDate,payload(headers)",
			});
			reads.push(id);
			if (id === "removed") return msg(id, "24", []);
			return msg(
				id,
				({ old: "9", boundary: "30", added: "10" } as Record<string, string>)[
					id
				] ?? "20",
			);
		},
	};
	assert.deepEqual(await qualifyGmailMetadata(host, scope, allow), {
		status: "complete",
		headers: [
			{
				messageId: "kept",
				threadId: "thread",
				receivedAtMs: 20,
				subject: "CI  update",
			},
			{
				messageId: "added",
				threadId: "thread",
				receivedAtMs: 10,
				subject: "CI  update",
			},
		],
	});
	assert.deepEqual(reads, ["kept", "removed", "old", "boundary", "added"]);
});

test("discard partial rows on revocation, provider failures, or incomplete pages", async () => {
	let active = true;
	const one = async () => ({ messages: [{ id: "kept" }] });
	assert.deepEqual(
		await qualifyGmailMetadata(
			{
				list: one,
				get: async () => {
					active = false;
					return msg("kept");
				},
			},
			scope,
			() => active,
		),
		incomplete,
	);
	assert.deepEqual(
		await qualifyGmailMetadata(
			{
				list: one,
				get: async () => {
					throw new Error("provider payload is not exposed");
				},
			},
			scope,
			allow,
		),
		incomplete,
	);
	for (const repeat of [true, false]) {
		let pages = 0;
		assert.deepEqual(
			await qualifyGmailMetadata(
				{
					list: async () => ({
						...(await one()),
						nextPageToken: repeat ? "same" : String(++pages),
					}),
					get: async () => msg("kept"),
				},
				scope,
				allow,
			),
			incomplete,
		);
	}
});

test("read budget is global, and successful empty differs from a failure", async () => {
	let reads = 0;
	assert.deepEqual(
		await qualifyGmailMetadata(
			{
				list: async ({ pageToken }) =>
					pageToken
						? { messages: [{ id: "extra" }] }
						: {
								messages: Array.from({ length: 25 }, (_, i) => ({
									id: String(i),
								})),
								nextPageToken: "more",
							},
				get: async (id) => {
					reads++;
					return msg(id);
				},
			},
			scope,
			allow,
		),
		incomplete,
	);
	assert.equal(reads, 25);
	assert.deepEqual(
		await qualifyGmailMetadata(
			{
				list: async () => ({}),
				get: async () => {
					assert.fail("No metadata reads");
				},
			},
			scope,
			allow,
		),
		{ status: "complete", headers: [] },
	);
});
