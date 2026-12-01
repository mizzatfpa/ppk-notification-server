import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clashMessage,
  findClashes,
  meetingTimeError,
  replacementError,
  rescheduleError,
  weeklyMeetings,
} from "../src/scheduleRules.js";

const H = 60 * 60_000;
// 2026-12-07 08.00 WIB = 01.00 UTC.
const start = Date.parse("2026-12-07T01:00:00.000Z");
const base = {
  id: "other",
  status: "scheduled",
  classId: "k1",
  labId: "A1",
  assistantIds: ["aslab", "asprak-1"],
  participantIds: ["s1", "s2"],
  startsAtMs: start,
  endsAtMs: start + 2 * H,
  courseName: "PPK",
  groupName: "A",
};
const candidate = {
  classId: "k2",
  labId: "B2",
  assistantIds: ["aslab", "asprak-2"],
  participantIds: ["s9"],
  startsAtMs: start + H,
  endsAtMs: start + 3 * H,
};

test("findClashes: tidak bentrok bila hanya sama-sama memuat Aslab", () => {
  assert.deepEqual(findClashes(candidate, [base], ["aslab"]), []);
});

test("findClashes: mendeteksi lab, Asprak, kelas, dan Praktikan", () => {
  const all = {
    ...candidate,
    labId: "A1",
    classId: "k1",
    assistantIds: ["asprak-1"],
    participantIds: ["s2"],
  };
  const [clash] = findClashes(all, [base], ["aslab"]);
  assert.deepEqual(clash.reasons, ["lab", "asprak", "class", "praktikan"]);
  assert.equal(
    clashMessage([clash]),
    "Bentrok dengan PPK A (lab yang sama, Asprak yang sama, kelas yang sama, Praktikan yang sama).",
  );
});

test("findClashes: abaikan sesi bersebelahan, batal, terlewat, dan diri sendiri", () => {
  const lab = { ...candidate, labId: "A1" };
  const adjacent = { ...base, startsAtMs: start - 2 * H, endsAtMs: start + H };
  assert.deepEqual(findClashes(lab, [adjacent], []), []);
  for (const status of ["cancelled", "missed"]) {
    assert.deepEqual(findClashes(lab, [{ ...base, status }], []), []);
  }
  assert.deepEqual(findClashes({ ...lab, id: "other" }, [base], []), []);
});

test("weeklyMeetings: jam WIB yang sama tiap minggu", () => {
  const { meetings } = weeklyMeetings({
    firstDate: "2026-12-07",
    startHour: 8,
    endHour: 10,
    count: 3,
  });
  assert.deepEqual(
    meetings.map((m) => [m.meetingNumber, new Date(m.startsAtMs).toISOString()]),
    [
      [1, "2026-12-07T01:00:00.000Z"],
      [2, "2026-12-14T01:00:00.000Z"],
      [3, "2026-12-21T01:00:00.000Z"],
    ],
  );
  assert.ok(weeklyMeetings({ firstDate: "x", startHour: 8, endHour: 10, count: 1 }).error);
  assert.ok(weeklyMeetings({ firstDate: "2026-12-07", startHour: 8, endHour: 10, count: 17 }).error);
  assert.ok(weeklyMeetings({ firstDate: "2026-12-07", startHour: 6, endHour: 8, count: 1 }).error);
});

test("meetingTimeError: jam bulat, 1–4 jam, 07.00–20.00 WIB", () => {
  assert.equal(meetingTimeError(base), null);
  assert.ok(meetingTimeError({ startsAtMs: start + 1, endsAtMs: start + 2 * H }));
  assert.ok(meetingTimeError({ startsAtMs: start, endsAtMs: start + 5 * H }));
  // 19.00–21.00 WIB melewati jam terakhir.
  assert.ok(meetingTimeError({ startsAtMs: start + 11 * H, endsAtMs: start + 13 * H }));
});

test("rescheduleError: hanya sesi terjadwal, paling lambat 1 jam sebelumnya", () => {
  assert.equal(rescheduleError(base, start - H), null);
  assert.ok(rescheduleError(base, start - H + 1));
  assert.ok(rescheduleError({ ...base, status: "open" }, start - 2 * H));
});

test("replacementError: satu pengganti untuk sesi batal atau terlewat", () => {
  assert.equal(replacementError({ ...base, status: "missed" }), null);
  assert.equal(replacementError({ ...base, status: "cancelled" }), null);
  assert.ok(replacementError(base));
  assert.ok(replacementError({ ...base, status: "missed", replacementSessionId: "x" }));
});
