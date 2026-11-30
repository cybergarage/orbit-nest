import { randomUUID } from "node:crypto";
import { canonicalJSON } from "@cybergarage/orbit/dist/core/execution/canonical-json.js";
import { EventStore } from "@cybergarage/orbit/dist/core/execution/event-store.js";
import type {
	DurableWorkStore,
	ScheduledRun,
} from "@cybergarage/orbit/dist/core/execution/scheduled-work.js";

const source = "synthetic-project-update";
const consumer = "nest-project-briefing";
const prefix = "source-briefing:";

interface Grant {
	scheduleId: string;
	token: string;
	task: unknown;
}

interface Fact {
	grant: Grant;
	revision: number;
}

/** Host-only qualification seam. No IPC, external accounts, or network source. */
export class BriefingEvents {
	private readonly events: EventStore;

	constructor(file: string) {
		this.events = new EventStore(file);
	}

	bind(scheduleId: string, task: unknown): void {
		this.events.transact((state) => {
			const prior = state.data.grant as Grant | undefined;
			if (
				prior?.scheduleId === scheduleId &&
				canonicalJSON(prior.task) === canonicalJSON(task)
			)
				return;
			state.data.grant = { scheduleId, task, token: randomUUID() };
		});
	}

	revoke(botId?: string): void {
		this.events.transact((state) => {
			const grant = state.data.grant as Grant | undefined;
			if (
				!botId ||
				(grant?.task as { botId?: string } | undefined)?.botId === botId
			)
				delete state.data.grant;
		});
	}

	accept(input: unknown): void {
		const value = input as {
			source?: unknown;
			id?: unknown;
			revision?: unknown;
		};
		if (
			!value ||
			Object.keys(value).length !== 3 ||
			value.source !== source ||
			typeof value.id !== "string" ||
			!/^[A-Za-z0-9-]{1,120}$/.test(value.id) ||
			typeof value.revision !== "number" ||
			!Number.isSafeInteger(value.revision) ||
			value.revision < 1
		)
			throw new Error("Invalid or unsupported briefing event");
		const state = this.events.snapshot();
		const grant = state.data.grant as Grant | undefined;
		if (!grant) throw new Error("Briefing event source is disabled");
		const id = prefix + value.id;
		const prior = state.events.find((event) => event.id === id);
		if (prior) {
			if ((prior.payload as Fact).revision !== value.revision)
				throw new Error("Conflicting briefing event ID");
			return;
		}
		this.events.accept(
			{
				id,
				key: source,
				source,
				type: "project-updated",
				payload: { grant, revision: value.revision },
			},
			consumer,
		);
	}

	reconcile(work: DurableWorkStore): void {
		const state = this.events.snapshot();
		const grant = state.data.grant as Grant | undefined;
		const schedules = work.snapshot().schedules;
		const current =
			grant && schedules.find((item) => item.id === grant.scheduleId);
		const pending = state.deliveries.filter(
			(delivery) =>
				delivery.consumer === consumer && delivery.status === "pending",
		);
		if (!pending.length) return;
		const runIds = new Map<string, string>();
		for (const delivery of pending) {
			const event = state.events.find((item) => item.id === delivery.eventId);
			if (!event) throw new Error("Briefing event is missing");
			const { grant: captured } = event.payload as Fact;
			if (
				!grant ||
				current?.effect !== "read" ||
				canonicalJSON(current.payload) !== canonicalJSON(grant.task) ||
				canonicalJSON(captured) !== canonicalJSON(grant)
			) {
				this.events.cancel(event.id, consumer);
				continue;
			}
			// Core enqueue is idempotent: if the host dies before acknowledging
			// this delivery, reopening binds the same occurrence, never a new run.
			runIds.set(event.id, work.enqueue(event.id, captured.task));
		}
		if (runIds.size)
			this.events.admit(consumer, (event) => {
				const runId = runIds.get(event.id);
				if (!runId) throw new Error("Briefing delivery has no matching work");
				return runId;
			});
	}

	authorize(run: ScheduledRun, scheduleId: string): string | undefined {
		if (!run.occurrenceId.startsWith(prefix)) return undefined;
		const state = this.events.snapshot();
		const grant = state.data.grant as Grant | undefined;
		const event = state.events.find((item) => item.id === run.occurrenceId);
		const captured = (event?.payload as Fact | undefined)?.grant;
		if (
			!grant ||
			!captured ||
			grant.scheduleId !== scheduleId ||
			event?.source !== source ||
			event.type !== "project-updated" ||
			canonicalJSON(captured) !== canonicalJSON(grant) ||
			canonicalJSON(captured.task) !== canonicalJSON(run.payload) ||
			!state.deliveries.some(
				(delivery) =>
					delivery.consumer === consumer &&
					delivery.eventId === event.id &&
					delivery.status === "acknowledged" &&
					delivery.jobId === run.id,
			)
		)
			throw new Error(
				"Briefing event permission is unavailable or was revoked",
			);
		return grant.token;
	}

	close(): void {
		this.events.close();
	}
}
