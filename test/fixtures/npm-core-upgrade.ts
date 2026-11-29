import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { ProjectContext } from "../../src/project-context";
import { SyntheticRuntime } from "../ollama-fixture";

const [phase, root] = process.argv.slice(2);
assert.ok(phase === "seed" || phase === "verify");
assert.ok(root && path.isAbsolute(root));
const bot = "research";
const note = "Synthetic upgrade note: use cobalt.";
const original = "Synthetic old-version conversation";
let calls = 0;
const runtime = new SyntheticRuntime(
	path.join(root, "work.json"),
	(async () => {
		calls++;
		return Response.json({ message: { content: "Synthetic reply" } });
	}) as typeof fetch,
);
try {
	const context = await ProjectContext.open(
		path.join(root, "context"),
		runtime,
	);
	runtime.context = context;
	if (phase === "seed") {
		const project = randomUUID();
		const first = randomUUID();
		const second = randomUUID();
		await context.createProject(bot, "Upgrade fixture", project);
		await context.createSession(bot, project, "First", first);
		await context.createSession(bot, project, "Second", second);
		await context.select(bot, first);
		await context.addMemory(bot, note, randomUUID(), first);
		await runtime.chat(bot, original, "seed-conversation");
		await runtime.tick();
		const state = runtime.store.snapshot();
		assert.equal(
			state.runs.find(
				(r) =>
					(r.payload as { nestMessageId?: string }).nestMessageId ===
					"seed-conversation",
			)?.status,
			"succeeded",
		);
		runtime.schedule(bot, "Synthetic scheduled request", 1440, "chat");
		const [schedule] = runtime.store.snapshot().schedules;
		await context.select(bot, second);
		await fs.writeFile(
			path.join(root, "expected.json"),
			JSON.stringify({ project, first, second, schedule }),
			{ flag: "wx" },
		);
	} else {
		const { project, first, second, schedule } = JSON.parse(
			await fs.readFile(path.join(root, "expected.json"), "utf8"),
		);
		const view = await context.view(bot);
		assert.equal(view.selected, second);
		assert.equal(view.projects[0]?.id, project);
		assert.deepEqual(
			new Set(view.sessions.map((s) => s.sessionId)),
			new Set([first, second]),
		);
		assert.match(
			JSON.stringify(view.notes),
			/Synthetic upgrade note: use cobalt/,
		);
		assert.deepEqual(runtime.store.snapshot().schedules, [schedule]);
		const old = runtime.store
			.snapshot()
			.runs.find(
				(r) =>
					(r.payload as { nestMessageId?: string }).nestMessageId ===
					"seed-conversation",
			);
		assert.equal(old?.status, "succeeded");
		assert.equal(
			runtime.notifications
				.list(runtime.store.snapshot())
				.filter((n) => n.target?.sessionId === first).length,
			1,
		);
		await runtime.tick();
		assert.equal(calls, 0);
		runtime.store.materialize(schedule.next);
		runtime.store.materialize(schedule.next);
		await runtime.tick();
		assert.equal(calls, 1);
		assert.equal(
			runtime.store
				.snapshot()
				.runs.filter((r) => r.id !== old?.id && r.status === "succeeded")
				.length,
			1,
		);
	}
	console.log(`Synthetic Nest upgrade fixture: ${phase} passed`);
} finally {
	await runtime.close();
}
