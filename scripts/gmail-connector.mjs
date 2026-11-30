import { stdin, stdout } from "node:process";

const maxBytes = 256 * 1024;
const maxRows = 200;
const maxResults = 25;

function project(fixture) {
	if (!Array.isArray(fixture) || fixture.length > maxRows)
		throw new Error("invalid fixture");
	const byId = new Map();
	for (const row of fixture) {
		if (
			!row ||
			typeof row.messageId !== "string" ||
			!/^[A-Za-z0-9_-]{1,128}$/.test(row.messageId) ||
			typeof row.threadId !== "string" ||
			!/^[A-Za-z0-9_-]{1,128}$/.test(row.threadId) ||
			!Number.isSafeInteger(row.receivedAtMs) ||
			row.receivedAtMs < 0 ||
			typeof row.subject !== "string"
		)
			throw new Error("invalid message");
		const summary = {
			messageId: row.messageId,
			threadId: row.threadId,
			receivedAtMs: row.receivedAtMs,
			subject: row.subject.replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 200),
		};
		const prior = byId.get(row.messageId);
		if (prior && JSON.stringify(prior) !== JSON.stringify(summary))
			throw new Error("conflicting message");
		byId.set(row.messageId, summary);
	}
	const rows = [...byId.values()].sort(
		(a, b) =>
			b.receivedAtMs - a.receivedAtMs ||
			(a.messageId < b.messageId ? -1 : Number(a.messageId > b.messageId)),
	);
	return {
		status: "ok",
		trust: "untrusted-mail-data",
		truncated: rows.length > maxResults,
		messages: rows.slice(0, maxResults),
	};
}

try {
	// The only supported operation is offline. No provider session or file path input.
	if (
		JSON.stringify(process.argv.slice(2)) !==
		'["gmail","triage","--format","json"]'
	)
		throw new Error("unsupported operation");
	const chunks = [];
	let bytes = 0;
	for await (const chunk of stdin) {
		bytes += chunk.length;
		if (bytes > maxBytes) throw new Error("input too large");
		chunks.push(chunk);
	}
	const fixture = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	stdout.write(`${JSON.stringify(project(fixture))}\n`);
} catch {
	// Never print provider payload or untrusted text on an error path.
	stdout.write('{"status":"unavailable"}\n');
	process.exitCode = 1;
}
