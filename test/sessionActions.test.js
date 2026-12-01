import assert from "node:assert/strict";
import { test } from "node:test";
import {
  OPEN_EARLY_MS,
  closeExpiredSession,
  dueSessionIds,
  openSessionPatch,
  classSessionPatch,
  classToleranceMinutes,
  onTimeDeadlineMs,
} from "../src/sessionActions.js";

const startsAtMs = Date.parse("2026-11-29T08:00:00.000Z");
const endsAtMs = Date.parse("2026-11-29T10:00:00.000Z");
const now = Date.parse("2026-11-29T08:30:00.000Z");
const scheduled = {
  id: "s1",
  status: "scheduled",
  labId: "lab-a",
  assistantIds: ["asprak-1"],
  startsAt: new Date(startsAtMs).toISOString(),
  endsAt: new Date(endsAtMs).toISOString(),
  startsAtMs,
  endsAtMs,
};

test("openSessionPatch hanya membuka sesi scheduled di jendela jadwal", () => {
  assert.deepEqual(openSessionPatch(scheduled, now), {
    patch: {
      status: "open",
      openedAt: "2026-11-29T08:30:00.000Z",
      closedAt: null,
    },
  });
  assert.deepEqual(openSessionPatch(scheduled, startsAtMs - OPEN_EARLY_MS).patch, {
    status: "open",
    openedAt: "2026-11-29T07:45:00.000Z",
    closedAt: null,
  });
  assert.deepEqual(openSessionPatch(scheduled, startsAtMs - OPEN_EARLY_MS - 1), {
    error: "outside_window",
  });
  assert.deepEqual(openSessionPatch(scheduled, endsAtMs + 1), {
    error: "outside_window",
  });
});

test("openSessionPatch menolak sesi closed, cancelled, dan open", () => {
  for (const status of ["closed", "cancelled", "open"]) {
    assert.deepEqual(openSessionPatch({ ...scheduled, status }, now), {
      error: "invalid_status",
    });
  }
});

test("openSessionPatch menolak konflik sesi open asprak yang sama", () => {
  const other = {
    ...scheduled,
    id: "s2",
    status: "open",
    labId: "lab-b",
  };
  assert.deepEqual(openSessionPatch(scheduled, now, [other], "asprak-1"), {
    error: "active_session_conflict",
  });
  assert.ok(
    openSessionPatch(scheduled, now, [other], "asprak-2").patch,
    "asprak lain tidak menghalangi",
  );
});

test("closeExpiredSession menutup sesi open tepat pada jam selesai", () => {
  const open = { ...scheduled, status: "open" };
  assert.equal(closeExpiredSession(open, endsAtMs - 1), null);
  assert.deepEqual(closeExpiredSession(open, endsAtMs), {
    status: "closed",
    closedAt: "2026-11-29T10:00:00.000Z",
  });
  const closed = { ...open, status: "closed" };
  assert.equal(closeExpiredSession(closed, endsAtMs), null);
  assert.equal(closeExpiredSession({ ...open, status: "cancelled" }, endsAtMs), null);
});

test("closeExpiredSession menandai sesi yang tidak dibuka sebagai terlewat", () => {
  assert.equal(closeExpiredSession(scheduled, endsAtMs - 1), null);
  assert.deepEqual(closeExpiredSession(scheduled, endsAtMs), {
    status: "missed",
    missedAt: "2026-11-29T10:00:00.000Z",
  });
});

test("dueSessionIds memilih sesi open dan scheduled yang lewat jam selesai", () => {
  const open = { ...scheduled, status: "open" };
  const later = { ...open, endsAtMs: endsAtMs + 60 * 60_000 };
  const sessions = new Map([
    ["due", open],
    ["closed", { ...open, status: "closed" }],
    ["missed", scheduled],
    ["later", later],
  ]);
  assert.deepEqual(dueSessionIds(sessions, endsAtMs), ["due", "missed"]);
  assert.deepEqual(dueSessionIds([], endsAtMs), []);
});

test("openSessionPatch: Aslab membuka atas nama Asprak, batas satu sesi milik Asprak", () => {
  const session = { ...scheduled, assistantIds: ["aslab", "asprak-1"] };
  const asprakOpen = { ...scheduled, id: "s2", status: "open", assistantIds: ["aslab", "asprak-1"] };
  const otherOpen = { ...asprakOpen, assistantIds: ["aslab", "asprak-2"] };
  assert.ok(openSessionPatch(session, now, [otherOpen], "aslab", true).patch);
  assert.deepEqual(openSessionPatch(session, now, [asprakOpen], "aslab", true), {
    error: "active_session_conflict",
  });
});

test("classSessionPatch menyalin roster dan toleransi dari kelas", () => {
  assert.deepEqual(
    classSessionPatch({
      participantIds: ["b", "a", "b", 7, ""],
      assistantIds: ["aslab", "asprak-1"],
      toleranceMinutes: 20,
    }),
    {
      participantIds: ["b", "a"],
      assistantIds: ["aslab", "asprak-1"],
      toleranceMinutes: 20,
    },
  );
  assert.deepEqual(classSessionPatch({ toleranceMinutes: 90 }), {
    participantIds: [],
    assistantIds: [],
    toleranceMinutes: 15,
  });
  // Tanpa dokumen kelas, roster sesi tidak ditimpa.
  assert.deepEqual(classSessionPatch(null), { toleranceMinutes: 15 });
});

test("classToleranceMinutes: bilangan bulat 0-30, selain itu 15", () => {
  assert.equal(classToleranceMinutes(0), 0);
  assert.equal(classToleranceMinutes(30), 30);
  assert.equal(classToleranceMinutes(31), 15);
  assert.equal(classToleranceMinutes(120), 15);
  assert.equal(classToleranceMinutes(7.5), 15);
  assert.equal(classToleranceMinutes(undefined), 15);
});

test("onTimeDeadlineMs: maks(jadwal, dibuka) + toleransi", () => {
  const start = Date.parse("2026-11-25T10:00:00.000Z");
  const session = (openedAt, toleranceMinutes = 15) => ({
    startsAtMs: start,
    startsAt: new Date(start).toISOString(),
    openedAt,
    toleranceMinutes,
  });
  // Proses bisnis §8: dibuka 09.50 -> batas 10.15; dibuka 10.11 -> batas 10.26.
  assert.equal(
    onTimeDeadlineMs(session("2026-11-25T09:50:00.000Z")),
    Date.parse("2026-11-25T10:15:00.000Z"),
  );
  assert.equal(
    onTimeDeadlineMs(session("2026-11-25T10:11:00.000Z")),
    Date.parse("2026-11-25T10:26:00.000Z"),
  );
  assert.equal(
    onTimeDeadlineMs(session(null, 20)),
    Date.parse("2026-11-25T10:20:00.000Z"),
  );
  assert.equal(
    onTimeDeadlineMs(session("2026-11-25T09:50:00.000Z", 90)),
    Date.parse("2026-11-25T10:15:00.000Z"),
  );
});
