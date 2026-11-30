interface CalendarQuery {
	calendarId: string;
	timeMin: string;
	timeMax: string;
}

interface BusyInterval {
	start: string;
	end: string;
}

type CalendarAvailability =
	| { status: "available"; busy: BusyInterval[] }
	| { status: "unavailable" };

const maxWindow = 48 * 60 * 60 * 1000;
const maxIntervals = 512;

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function instant(value: unknown): number {
	if (typeof value !== "string") return NaN;
	const match =
		/^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(
			value,
		);
	if (!match || match[0] !== value) return NaN;
	const day = Date.parse(`${match[1]}T00:00:00Z`);
	// Date.parse alone can normalize an impossible calendar date into March.
	if (
		!Number.isFinite(day) ||
		new Date(day).toISOString().slice(0, 10) !== match[1]
	)
		return NaN;
	return Date.parse(value);
}

/** Decode one approved Google FreeBusy projection. Does not perform the read. */
export function decodeCalendarAvailability(
	query: CalendarQuery,
	response: unknown,
): CalendarAvailability {
	const min = instant(query.timeMin);
	const max = instant(query.timeMax);
	if (!query.calendarId || !(max > min) || max - min > maxWindow)
		throw new Error("Invalid calendar availability query");

	const unavailable = { status: "unavailable" } as const;
	const root = record(response);
	const calendars = record(root?.calendars);
	if (
		root?.kind !== "calendar#freeBusy" ||
		instant(root.timeMin) !== min ||
		instant(root.timeMax) !== max ||
		!calendars ||
		!Object.hasOwn(calendars, query.calendarId)
	)
		return unavailable;
	const calendar = record(calendars[query.calendarId]);
	if (
		!calendar ||
		(Object.hasOwn(calendar, "errors") &&
			(!Array.isArray(calendar.errors) || calendar.errors.length > 0)) ||
		!Array.isArray(calendar.busy) ||
		calendar.busy.length > maxIntervals
	)
		return unavailable;

	const intervals: { start: number; end: number }[] = [];
	for (const item of calendar.busy) {
		const slot = record(item);
		const start = instant(slot?.start);
		const end = instant(slot?.end);
		if (!(end > start)) return unavailable;
		if (end > min && start < max)
			intervals.push({ start: Math.max(start, min), end: Math.min(end, max) });
	}
	intervals.sort((a, b) => a.start - b.start || a.end - b.end);
	const merged: typeof intervals = [];
	for (const slot of intervals) {
		const last = merged.at(-1);
		if (last && slot.start <= last.end) last.end = Math.max(last.end, slot.end);
		else merged.push(slot);
	}
	return {
		status: "available",
		busy: merged.map(({ start, end }) => ({
			start: new Date(start).toISOString(),
			end: new Date(end).toISOString(),
		})),
	};
}
