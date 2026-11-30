import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ProjectContext } from "../src/project-context";
import { SyntheticRuntime } from "./ollama-fixture";

const bot = "research";
const template = "project-briefing";
const notes = ["Cobalt is the approved field color.", "Foreign private note."];

async function fixture(onInference?: () => Promise<void>) {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "nest-briefing-"));
	const work = path.join(root, "work.json");
	const requests: string[] = [];
	const model = (async (_url, init) => {
		requests.push(String(init?.body));
		await onInference?.();
		return Response.json({
			message: { content: "Synthetic Project briefing" },
		});
	}) as typeof fetch;
	const open = async () => {
		const runtime = new SyntheticRuntime(work, model);
		const context = await ProjectContext.open(
			path.join(root, "context"),
			runtime,
		);
		runtime.context = context;
		return { runtime, context };
	};
	const { runtime, context } = await open();
	const projects = [];
	for (const [index, note] of notes.entries()) {
		const project = randomUUID();
		const session = randomUUID();
		await context.createProject(bot, `Project ${index}`, project);
		await context.createSession(bot, project, `Chat ${index}`, session);
		await context.select(bot, session);
		await context.addMemory(bot, note, randomUUID(), session);
		projects.push({ project, session });
	}
	await context.select(bot, projects[0].session);
	runtime.schedule(bot, "Summarize recorded decisions", 1440, template);
	const [routine] = runtime.store.snapshot().schedules;
	return { root, requests, routine, projects, runtime, context, open };
}

test("briefings start paused and produce one scoped local Inbox receipt per run", async () => {
	const f = await fixture();
	let { runtime } = f;
	try {
		const state = () => runtime.store.snapshot();
		assert.equal(f.routine.paused, true);
		assert.deepEqual(runtime.store.materialize(f.routine.next), []);
		const manual = runtime.store.enqueue("manual:briefing", f.routine.payload);
		assert.equal(
			runtime.store.enqueue("manual:briefing", f.routine.payload),
			manual,
		);
		await f.context.select(bot, f.projects[1].session);
		await runtime.tick();
		assert.equal(
			state().runs.find((run) => run.id === manual)?.status,
			"succeeded",
		);
		assert.equal(f.requests.length, 1);
		assert.match(f.requests[0], /Cobalt is the approved field color/);
		assert.doesNotMatch(f.requests[0], /Foreign private note|"tools":/);
		assert.equal(
			runtime.notifications.list(state()).find((n) => n.runId === manual)
				?.target?.sessionId,
			f.projects[0].session,
		);
		assert.doesNotMatch(
			JSON.stringify(state().data.projectContext),
			new RegExp(manual),
		);

		const target = runtime.store.snapshot().schedules[0].payload as {
			context: NonNullable<ReturnType<ProjectContext["selection"]>>;
		};
		const lease = await f.context.begin(
			target.context,
			"inspect-briefing-transcript",
		);
		try {
			assert.deepEqual(lease.history, []);
		} finally {
			await lease.close();
		}

		runtime.pauseRoutine(f.routine.id, false);
		const [next] = state().schedules;
		assert.equal(runtime.store.materialize(next.next).length, 1);
		assert.deepEqual(runtime.store.materialize(next.next), []);
		await runtime.tick();
		await runtime.close();
		({ runtime } = await f.open());
		await runtime.tick();
		assert.equal(f.requests.length, 2);
		const receipts = runtime.notifications.list(state());
		assert.equal(receipts.length, 2);
		assert.ok(
			receipts.every((r) => r.target?.projectId === f.projects[0].project),
		);
	} finally {
		await runtime.close();
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test("overdue briefing ticks coalesce and the queued scope survives reopening", async () => {
	const f = await fixture();
	let { runtime } = f;
	try {
		runtime.pauseRoutine(f.routine.id, false);
		const [schedule] = runtime.store.snapshot().schedules;
		assert.ok(schedule.interval);
		const latestDue = schedule.next + 3 * schedule.interval;
		const now = latestDue + 1;

		// Use the Core clock input to represent a host that missed three intervals.
		// Close after admission, before the host claims or calls the model.
		const admitted = runtime.store.materialize(now);
		assert.equal(admitted.length, 1);
		const [occurrence] = runtime.store.snapshot().occurrences;
		assert.equal(occurrence.due, latestDue);
		assert.equal(occurrence.scheduleId, schedule.id);
		assert.equal(runtime.store.snapshot().runs[0]?.status, "queued");
		assert.equal(f.requests.length, 0);
		await runtime.close();

		const reopened = await f.open();
		({ runtime } = reopened);
		await reopened.context.select(bot, f.projects[1].session);
		assert.deepEqual(runtime.store.materialize(now), []);
		await runtime.tick();
		await runtime.tick();

		const state = runtime.store.snapshot();
		assert.deepEqual(state.occurrences, [occurrence]);
		assert.equal(state.schedules[0]?.next, latestDue + schedule.interval);
		assert.equal(state.runs.length, 1);
		assert.equal(state.runs[0]?.id, occurrence.runId);
		assert.equal(state.runs[0]?.status, "succeeded");
		assert.equal(state.attempts.length, 1);
		assert.equal(f.requests.length, 1);
		assert.match(f.requests[0], /Cobalt is the approved field color/);
		assert.doesNotMatch(f.requests[0], /Foreign private note/);
		const receipts = runtime.notifications.list(state);
		assert.equal(receipts.length, 1);
		assert.equal(receipts[0]?.runId, occurrence.runId);
		assert.equal(receipts[0]?.target?.sessionId, f.projects[0].session);
	} finally {
		await runtime.close();
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test("an interrupted registration or revoked Project membership cannot call the model", async () => {
	const f = await fixture();
	try {
		// Simulate a crash between Core's create/unpause and a durable grant.
		f.runtime.store.pause(f.routine.id, false);
		await f.runtime.tick();
		assert.equal(f.runtime.store.snapshot().schedules[0].paused, true);
		await f.context.projects.changeMembership(f.projects[0].session, {
			projectId: f.projects[1].project,
			sourceProjectId: f.projects[0].project,
			operationId: randomUUID(),
			expectedRevision: 1,
		});
		const run = f.runtime.store.enqueue("manual:revoked", f.routine.payload);
		await f.runtime.tick();
		const state = f.runtime.store.snapshot();
		assert.equal(state.runs.find((r) => r.id === run)?.status, "failed");
		assert.match(
			state.runs.find((r) => r.id === run)?.result ?? "",
			/membership|scope/i,
		);
		assert.equal(f.requests.length, 0);
		assert.equal(f.runtime.notifications.list(state).length, 0);
	} finally {
		await f.runtime.close();
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test("pausing and resuming cannot restore authority to in-flight output", async () => {
	let didArrive!: () => void;
	const arrived = new Promise<void>((resolve) => {
		didArrive = resolve;
	});
	let unblock!: () => void;
	const finish = new Promise<void>((resolve) => {
		unblock = resolve;
	});
	const f = await fixture(async () => {
		didArrive();
		await finish;
	});
	let pending: Promise<void> | undefined;
	try {
		f.runtime.pauseRoutine(f.routine.id, false);
		const [routine] = f.runtime.store.snapshot().schedules;
		f.runtime.store.materialize(routine.next);
		pending = f.runtime.tick();
		await Promise.race([
			arrived,
			pending.then(() => {
				throw Error("Briefing did not reach the synthetic model");
			}),
		]);
		f.runtime.pauseRoutine(routine.id, true);
		f.runtime.pauseRoutine(routine.id, false);
		unblock();
		await pending;
		const state = f.runtime.store.snapshot();
		assert.equal(state.runs[0]?.status, "failed");
		assert.match(state.runs[0]?.result ?? "", /permission changed/);
		assert.equal(f.runtime.notifications.list(state).length, 0);
	} finally {
		unblock();
		await pending;
		await f.runtime.close();
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

for (const change of [
	"own note",
	"other Project note",
	"membership",
] as const) {
	test(`briefing commit rechecks its captured scope after a change to ${change}`, async () => {
		let signalInference!: () => void;
		const inference = new Promise<void>((resolve) => {
			signalInference = resolve;
		});
		let finishInference!: () => void;
		const response = new Promise<void>((resolve) => {
			finishInference = resolve;
		});
		const f = await fixture(async () => {
			signalInference();
			await response;
		});
		let pending: Promise<void> | undefined;
		try {
			const runId = f.runtime.store.enqueue(
				"manual:change-during-briefing",
				f.routine.payload,
			);
			pending = f.runtime.tick();
			await Promise.race([
				inference,
				pending.then(() => {
					throw Error("Briefing did not reach the synthetic model");
				}),
			]);
			const [own, other] = f.projects;
			if (change === "membership") {
				await f.context.projects.changeMembership(own.session, {
					projectId: other.project,
					sourceProjectId: own.project,
					operationId: randomUUID(),
					expectedRevision: 1,
				});
			} else {
				const target = change === "own note" ? own : other;
				await f.context.select(bot, target.session);
				await f.context.addMemory(
					bot,
					"A note added while inference was in flight.",
					randomUUID(),
					target.session,
				);
			}
			finishInference();
			await pending;
			const state = f.runtime.store.snapshot();
			const run = state.runs.find((r) => r.id === runId);
			const notifications = f.runtime.notifications.list(state);
			const [request] = f.requests;
			assert.equal(f.requests.length, 1);
			assert.match(request, /Cobalt is the approved field color/);
			assert.doesNotMatch(request, /Foreign private note|A note added/);
			if (change === "other Project note") {
				assert.equal(run?.status, "succeeded");
				assert.equal(notifications.length, 1);
				assert.equal(notifications[0].runId, runId);
				assert.equal(notifications[0].target?.sessionId, own.session);
			} else {
				assert.equal(run?.status, "failed");
				assert.match(
					run?.result ?? "",
					change === "own note" ? /notes changed/i : /membership|scope/i,
				);
				assert.doesNotMatch(run?.result ?? "", /Synthetic Project briefing/);
				assert.equal(notifications.length, 0);
			}
		} finally {
			finishInference();
			await pending;
			await f.runtime.close();
			await fs.rm(f.root, { recursive: true, force: true });
		}
	});
}

const syntheticEvent = {
	source: "synthetic-project-update",
	id: "dropped-ack",
	revision: 1,
};

test("source redelivery after a lost acknowledgement produces one receipt in the bound Project", async () => {
	const f = await fixture();
	let { runtime } = f;
	try {
		assert.throws(
			() => runtime.acceptBriefingEvent(syntheticEvent),
			/disabled/,
		);
		runtime.bindBriefingEventSource(f.routine.id);
		assert.throws(
			() =>
				runtime.acceptBriefingEvent({
					...syntheticEvent,
					source: "unapproved-source",
				}),
			/unsupported/,
		);
		assert.throws(
			() =>
				runtime.acceptBriefingEvent({
					...syntheticEvent,
					text: "Rejected instruction",
				}),
			/unsupported/,
		);
		runtime.acceptBriefingEvent(syntheticEvent);
		assert.equal(runtime.store.snapshot().runs.length, 0);
		// Commit Core work but deliberately omit the event acknowledgement.
		const original = runtime.store.enqueue(
			"source-briefing:dropped-ack",
			f.routine.payload,
		);
		await runtime.close();
		const reopened = await f.open();
		({ runtime } = reopened);
		await reopened.context.select(bot, f.projects[1].session);
		runtime.acceptBriefingEvent(syntheticEvent);
		assert.throws(
			() => runtime.acceptBriefingEvent({ ...syntheticEvent, revision: 2 }),
			/Conflicting/,
		);
		await runtime.tick();
		runtime.acceptBriefingEvent(syntheticEvent);
		await runtime.tick();
		const state = runtime.store.snapshot();
		assert.equal(state.schedules[0]?.paused, true);
		assert.equal(state.runs.length, 1);
		assert.equal(state.runs[0]?.status, "succeeded");
		assert.equal(state.attempts.length, 1);
		assert.equal(f.requests.length, 1);
		assert.match(f.requests[0], /Cobalt is the approved field color/);
		assert.doesNotMatch(
			f.requests[0],
			/Foreign private note|Rejected instruction|dropped-ack/,
		);
		const receipts = runtime.notifications.list(state);
		assert.equal(receipts.length, 1);
		const [receipt] = receipts;
		assert.equal(receipt.runId, original);
		assert.equal(receipt.botId, bot);
		assert.equal(receipt.target?.projectId, f.projects[0].project);
		assert.equal(receipt.target?.sessionId, f.projects[0].session);
		for (const [reader, session] of [
			[bot, f.projects[1].session],
			["documents", f.projects[0].session],
		]) {
			assert.throws(
				() => runtime.notifications.read(state, receipt.id, reader, session),
				/target changed/,
			);
		}
		assert.equal(runtime.notifications.list(state)[0]?.read, false);
	} finally {
		await runtime.close();
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test("revocation before dispatch cannot be undone by rebinding or redelivery", async () => {
	const f = await fixture();
	let { runtime } = f;
	try {
		runtime.bindBriefingEventSource(f.routine.id);
		runtime.acceptBriefingEvent(syntheticEvent);
		runtime.acceptBriefingEvent({ ...syntheticEvent, id: "pending-only" });
		const original = runtime.store.enqueue(
			"source-briefing:dropped-ack",
			f.routine.payload,
		);
		runtime.revokeBriefingEventSource();
		assert.throws(
			() => runtime.acceptBriefingEvent(syntheticEvent),
			/disabled/,
		);
		await runtime.close();
		({ runtime } = await f.open());
		runtime.bindBriefingEventSource(f.routine.id);
		runtime.acceptBriefingEvent(syntheticEvent);
		runtime.acceptBriefingEvent({ ...syntheticEvent, id: "pending-only" });
		await runtime.tick();
		await runtime.tick();
		const state = runtime.store.snapshot();
		assert.equal(state.runs.length, 1);
		assert.equal(state.runs[0]?.id, original);
		assert.equal(state.runs[0]?.status, "failed");
		assert.match(state.runs[0]?.result ?? "", /permission/);
		assert.equal(f.requests.length, 0);
		assert.equal(runtime.notifications.list(state).length, 0);
	} finally {
		await runtime.close();
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test("revocation during inference prevents a result even after rebinding", async () => {
	let arrived!: () => void;
	let unblock!: () => void;
	const inference = new Promise<void>((resolve) => {
		arrived = resolve;
	});
	const response = new Promise<void>((resolve) => {
		unblock = resolve;
	});
	const f = await fixture(async () => {
		arrived();
		await response;
	});
	let pending: Promise<void> | undefined;
	try {
		f.runtime.bindBriefingEventSource(f.routine.id);
		f.runtime.acceptBriefingEvent(syntheticEvent);
		pending = f.runtime.tick();
		await Promise.race([
			inference,
			pending.then(() => {
				throw Error("Briefing did not reach the synthetic model");
			}),
		]);
		f.runtime.revokeBriefingEventSource();
		f.runtime.bindBriefingEventSource(f.routine.id);
		unblock();
		await pending;
		f.runtime.acceptBriefingEvent(syntheticEvent);
		await f.runtime.tick();
		const state = f.runtime.store.snapshot();
		assert.equal(f.requests.length, 1);
		assert.equal(state.runs.length, 1);
		assert.equal(state.runs[0]?.status, "failed");
		assert.match(state.runs[0]?.result ?? "", /permission/);
		assert.doesNotMatch(
			state.runs[0]?.result ?? "",
			/Synthetic Project briefing/,
		);
		assert.equal(f.runtime.notifications.list(state).length, 0);
	} finally {
		unblock();
		await pending;
		await f.runtime.close();
		await fs.rm(f.root, { recursive: true, force: true });
	}
});
