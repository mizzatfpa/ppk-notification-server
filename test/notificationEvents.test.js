import assert from "node:assert/strict";
import { test } from "node:test";
import {
  fineWaivedEvents,
  leaveSubmittedEvents,
  manualEvents,
  noticeContent,
  sessionCancelledEvents,
  sessionEvents,
} from "../src/pushEvents.js";
import { stillEligibleFor } from "../src/watchHelpers.js";

const session = {
  status: "scheduled",
  participantIds: ["p1"],
  courseName: "PPK",
  groupName: "A",
};

test("jadwal digeser: Praktikan dan Aslab; sesi dibuka hanya Praktikan", () => {
  const moved = sessionEvents(session, { ...session, lab: "A1" }, "s1", [
    "aslab1",
  ]);
  assert.deepEqual(moved, [
    { type: "schedule_changed", sessionId: "s1", recipients: ["p1", "aslab1"] },
  ]);
  const opened = sessionEvents(session, { ...session, status: "open" }, "s1", [
    "aslab1",
  ]);
  assert.deepEqual(opened, [
    { type: "session_opened", sessionId: "s1", recipients: ["p1"] },
  ]);
});

test("sesi dibatalkan: hanya status cancelled", () => {
  const cancelled = { ...session, status: "cancelled" };
  assert.deepEqual(sessionCancelledEvents(cancelled, "s1", ["aslab1"]), [
    {
      type: "session_cancelled",
      sessionId: "s1",
      recipients: ["p1", "aslab1"],
    },
  ]);
  assert.deepEqual(
    sessionCancelledEvents({ ...session, status: "closed" }, "s1", ["aslab1"]),
    [],
  );
});

test("izin baru ke Asprak sesi, bukan izin manual", () => {
  assert.deepEqual(
    leaveSubmittedEvents({ status: "pending" }, "l1", ["as1", "bad/x"]),
    [{ type: "leave_submitted", leaveId: "l1", recipients: ["as1"] }],
  );
  assert.deepEqual(
    leaveSubmittedEvents({ status: "pending", manual: true }, "l1", ["as1"]),
    [],
  );
  assert.deepEqual(leaveSubmittedEvents({ status: "pending" }, "l1", []), []);
});

test("absen/izin manual dan denda dibebaskan ke Praktikan", () => {
  assert.deepEqual(manualEvents("leave_manual", "p1", { leaveId: "l1" }), [
    { type: "leave_manual", leaveId: "l1", recipients: ["p1"] },
  ]);
  assert.deepEqual(
    manualEvents("attendance_manual", "", { sessionId: "s1" }),
    [],
  );
  const fine = { status: "unpaid", studentId: "p1" };
  assert.equal(
    fineWaivedEvents(fine, { ...fine, status: "waived" }, "f1")[0].type,
    "fine_waived",
  );
  assert.deepEqual(
    fineWaivedEvents(fine, { ...fine, status: "paid" }, "f1"),
    [],
  );
  assert.match(
    noticeContent("session_cancelled", session).body,
    /PPK · A.*dibatalkan/,
  );
  assert.match(
    noticeContent("leave_submitted", { studentName: "Ana" }).body,
    /^Ana mengajukan izin/,
  );
});

test("stillEligibleFor: Aslab boleh menerima jadwal; izin baru selama menunggu", () => {
  const cancelled = { ...session, status: "cancelled" };
  assert.equal(
    stillEligibleFor(
      { sessionId: "s1", type: "session_cancelled", uid: "aslab1" },
      cancelled,
    ),
    true,
  );
  assert.equal(
    stillEligibleFor(
      { sessionId: "s1", type: "session_cancelled", uid: "p1" },
      session,
    ),
    false,
  );
  assert.equal(
    stillEligibleFor(
      { sessionId: "s1", type: "session_opened", uid: "aslab1" },
      { ...session, status: "open" },
    ),
    false,
  );
  assert.equal(
    stillEligibleFor(
      { leaveId: "l1", type: "leave_submitted", uid: "as1" },
      { status: "pending" },
    ),
    true,
  );
  assert.equal(
    stillEligibleFor(
      { leaveId: "l1", type: "leave_submitted", uid: "as1" },
      { status: "approved" },
    ),
    false,
  );
  assert.equal(
    stillEligibleFor(
      { fineId: "f1", type: "fine_waived", uid: "p1" },
      { studentId: "p1", status: "waived" },
    ),
    true,
  );
  assert.equal(
    stillEligibleFor({ fineId: "f1", type: "fine_issued", uid: "p1" }, null),
    false,
  );
});
