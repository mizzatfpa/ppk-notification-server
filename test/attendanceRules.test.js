import assert from "node:assert/strict";
import { test } from "node:test";
import {
  LEAVE_DECISION_MS,
  autoCancelLeavePatch,
  expireLeavePatch,
  fineAmountFrom,
  fineFor,
  manualLeaveError,
  openSessionError,
  punctualityAt,
  reasonOf,
  waivePatch,
} from "../src/attendanceRules.js";

const M = 60_000;
const start = Date.parse("2026-12-07T03:00:00.000Z");
const session = {
  status: "open",
  startsAtMs: start,
  endsAtMs: start + 120 * M,
  openedAt: new Date(start - 10 * M).toISOString(),
  toleranceMinutes: 15,
  participantIds: ["s1"],
  classId: "k1",
  courseName: "PPK",
  groupName: "A",
  labId: "A1",
};

test("punctualityAt: batas = max(jadwal, dibuka) + toleransi", () => {
  assert.deepEqual(punctualityAt(session, start + 15 * M), { punctuality: "ontime", minutesLate: 0 });
  assert.deepEqual(punctualityAt(session, start + 16 * M), { punctuality: "late", minutesLate: 1 });
  const lateOpen = { ...session, openedAt: new Date(start + 11 * M).toISOString() };
  assert.equal(punctualityAt(lateOpen, start + 26 * M).punctuality, "ontime");
});

test("fineFor dan waivePatch: satu denda, bebas hanya bila belum dibayar", () => {
  const fine = fineFor({
    sessionId: "x",
    session,
    attendance: { id: "x_s1", studentId: "s1", studentName: "Ana" },
    amount: fineAmountFrom(undefined),
    nowIso: "now",
  });
  assert.equal(fine.id, "fine_x_s1");
  assert.equal(fine.amount, 10_000);
  assert.equal(fine.status, "unpaid");
  assert.equal(waivePatch(fine, "r", "a", "now").status, "waived");
  assert.equal(waivePatch({ ...fine, status: "paid" }, "r", "a", "now"), null);
  assert.equal(fineAmountFrom("15000"), 15_000);
  assert.equal(fineAmountFrom("-1"), 10_000);
});

test("autoCancelLeavePatch: hanya izin yang menunggu", () => {
  assert.equal(autoCancelLeavePatch({ status: "pending" }, "now").status, "cancelled");
  assert.equal(autoCancelLeavePatch({ status: "rejected" }, "now"), null);
  assert.equal(autoCancelLeavePatch(null, "now"), null);
});

test("openSessionError dan reasonOf", () => {
  assert.equal(openSessionError(session, start), null);
  assert.ok(openSessionError({ ...session, status: "closed" }, start));
  assert.ok(openSessionError(session, session.endsAtMs + 1));
  assert.equal(reasonOf("  sakit "), "sakit");
  assert.equal(reasonOf(" "), null);
  assert.equal(reasonOf("x".repeat(301)), null);
});

test("manualLeaveError: sampai 1×24 jam, belum absen, belum diputuskan", () => {
  const base = { session, existingLeave: null, hasAttendance: false, studentId: "s1", nowMs: start };
  assert.equal(manualLeaveError(base), null);
  assert.equal(manualLeaveError({ ...base, existingLeave: { status: "pending" } }), null);
  assert.ok(manualLeaveError({ ...base, nowMs: session.endsAtMs + LEAVE_DECISION_MS + 1 }));
  assert.ok(manualLeaveError({ ...base, hasAttendance: true }));
  assert.ok(manualLeaveError({ ...base, studentId: "s9" }));
  assert.ok(manualLeaveError({ ...base, existingLeave: { status: "rejected" } }));
  assert.ok(manualLeaveError({ ...base, session: { ...session, status: "cancelled" } }));
});

test("expireLeavePatch: izin menunggu lewat batas keputusan", () => {
  const after = session.endsAtMs + LEAVE_DECISION_MS + 1;
  assert.equal(expireLeavePatch({ status: "pending" }, session, after, "now").status, "expired");
  assert.equal(expireLeavePatch({ status: "pending" }, session, after - 2, "now"), null);
  assert.equal(expireLeavePatch({ status: "approved" }, session, after, "now"), null);
});
