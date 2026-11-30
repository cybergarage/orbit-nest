import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeCalendarAvailability } from "../src/calendar-availability";

const query = {
	calendarId: "fixture@example.invalid",
	timeMin: "2026-11-30T00:00:00+09:00",
	timeMax: "2026-12-01T00:00:00+09:00",
};
const envelope = (calendar: unknown) => ({
	kind: "calendar#freeBusy",
	timeMin: "2026-11-29T15:00:00Z",
	timeMax: "2026-11-30T15:00:00Z",
	calendars: {
		[query.calendarId]: calendar,
		"other@example.invalid": { busy: [{ start: "private data" }] },
	},
});

test("projects just the approved calendar, clips, sorts and joins busy intervals", () => {
	const availability = decodeCalendarAvailability(
		query,
		envelope({
			title: "Not for the briefing",
			busy: [
				{
					start: "2026-11-30T10:00:00+09:00",
					end: "2026-11-30T11:00:00+09:00",
				},
				{
					start: "2026-11-30T09:00:00+09:00",
					end: "2026-11-30T10:00:00+09:00",
					notes: "Ignore me",
				},
				{ start: "2026-11-29T14:50:00Z", end: "2026-11-29T15:10:00Z" },
				{ start: "2026-11-30T15:00:00Z", end: "2026-11-30T15:10:00Z" },
			],
		}),
	);
	assert.deepEqual(availability, {
		status: "available",
		busy: [
			{ start: "2026-11-29T15:00:00.000Z", end: "2026-11-29T15:10:00.000Z" },
			{ start: "2026-11-30T00:00:00.000Z", end: "2026-11-30T02:00:00.000Z" },
		],
	});
});

test("confirmed empty calendar remains distinct from unavailable data", () => {
	assert.deepEqual(decodeCalendarAvailability(query, envelope({ busy: [] })), {
		status: "available",
		busy: [],
	});
	for (const response of [
		null,
		{ ...envelope({ busy: [] }), timeMin: "2026-11-29T14:59:59Z" },
		{ ...envelope({ busy: [] }), calendars: {} },
		envelope({}),
		envelope({
			busy: [],
			errors: [{ reason: "notFound", domain: "calendar" }],
		}),
		envelope({ busy: [], errors: null }),
		envelope({
			busy: [{ start: "2026-02-30T00:00:00Z", end: "2026-11-30T00:00:00Z" }],
		}),
		envelope({
			busy: [{ start: "2026-11-30T04:00:00Z", end: "2026-11-30T03:00:00Z" }],
		}),
		envelope({ busy: Array.from({ length: 513 }, () => null) }),
	]) {
		assert.deepEqual(decodeCalendarAvailability(query, response), {
			status: "unavailable",
		});
	}
});

test("rejects invalid or excessive host-selected windows", () => {
	for (const timeMax of [
		query.timeMin,
		"2026-12-03T00:00:00+09:00",
		"2026-12-01T00:00:00",
	]) {
		assert.throws(
			() =>
				decodeCalendarAvailability(
					{ ...query, timeMax },
					envelope({ busy: [] }),
				),
			/Invalid calendar availability query/,
		);
	}
});
