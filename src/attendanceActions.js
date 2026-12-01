import { fail } from "./backendActions.js";
import {
  WAIVE_REASONS,
  expireLeavePatch,
  fineFor,
  fineIdOf,
  manualLeaveError,
  waivePatch,
  openSessionError,
  punctualityAt,
  reasonOf,
} from "./attendanceRules.js";
import { commitAttendance } from "./attendanceWrites.js";
import { manualEvents } from "./pushEvents.js";

const text = (value) => (typeof value === "string" ? value.trim() : "");
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_IN = 30;

function idOf(value, label) {
  const id = text(value);
  if (!ID_PATTERN.test(id)) fail("invalid-argument", `${label} tidak valid.`);
  return id;
}

function requireReason(value) {
  const reason = reasonOf(value);
  if (!reason)
    fail("invalid-argument", "Alasan wajib diisi (maks. 300 karakter).");
  return reason;
}

/**
 * Aksi presensi oleh Asprak: absen manual, batal/koreksi absen, dan izin
 * manual (asumsi 29–30, 38), plus penanda izin kedaluwarsa (asumsi 37).
 */
export function createAttendanceActions({
  db,
  fineAmount,
  notify = async () => {},
  now = () => Date.now(),
}) {
  const users = db.collection("users");
  const sessions = db.collection("sessions");
  const attendance = db.collection("attendance");
  const leaves = db.collection("leave_requests");
  const fines = db.collection("fines");

  async function requireAssistant(uid) {
    const snap = await users.doc(uid).get();
    const role = snap.exists ? snap.get("role") : null;
    if (role !== "assistant" && role !== "lab_assistant") {
      fail("permission-denied", "Hanya Asprak sesi yang dapat melakukan ini.");
    }
  }

  /** Baca sesi di transaction dan pastikan aktor Asprak sesi itu. */
  async function sessionFor(tx, uid, sessionId) {
    const snap = await tx.get(sessions.doc(sessionId));
    if (!snap.exists)
      fail("not-found", "Sesi tidak ditemukan.", "session_not_found");
    const session = snap.data();
    if (!(session.assistantIds ?? []).includes(uid)) {
      fail("permission-denied", "Kamu bukan Asprak sesi ini.");
    }
    return session;
  }

  function requireOpen(session) {
    const error = openSessionError(session, now());
    if (error) fail("failed-precondition", error, "invalid_status");
  }

  /** Kabari Praktikan setelah transaction berhasil; gagal kirim tidak membatalkan aksi. */
  async function tellStudent(type, studentId, ids, session, nowIso) {
    try {
      await notify({
        eventId: `${type}:${Object.values(ids).join(":")}:${nowIso}`,
        eventTime: nowIso,
        notices: manualEvents(type, studentId, ids),
        source: {
          courseName: session.courseName,
          groupName: session.groupName,
        },
      });
    } catch (err) {
      console.error(`[notify] ${type} gagal`, err);
    }
  }

  function input(body) {
    return {
      sessionId: idOf(body?.sessionId, "sessionId"),
      studentId: idOf(body?.studentId, "studentId"),
      reason: requireReason(body?.reason),
    };
  }

  /** Asprak mengabsenkan Praktikan; status dari jam saat diabsenkan (asumsi 29). */
  async function manualCheckIn(uid, body) {
    await requireAssistant(uid);
    const { sessionId, studentId, reason } = input(body);
    const studentSnap = await users.doc(studentId).get();
    if (!studentSnap.exists || studentSnap.get("role") !== "student") {
      fail("not-found", "Praktikan tidak ditemukan.");
    }
    const student = studentSnap.data();

    const result = await db.runTransaction(async (tx) => {
      const session = await sessionFor(tx, uid, sessionId);
      requireOpen(session);
      if (!(session.participantIds ?? []).includes(studentId)) {
        fail("failed-precondition", "Praktikan tidak terdaftar di sesi ini.");
      }
      const atMs = now();
      const nowIso = new Date(atMs).toISOString();
      const payload = {
        id: `${sessionId}_${studentId}`,
        sessionId,
        classId: session.classId ?? "",
        studentId,
        studentName: student.displayName || "",
        ...(student.nim ? { studentNim: student.nim } : {}),
        checkedInAt: nowIso,
        ...punctualityAt(session, atMs),
        manual: true,
        manualReason: reason,
        markedBy: uid,
      };
      const failure = await commitAttendance(tx, db, {
        sessionId,
        session,
        payload,
        fineAmount,
        nowIso,
      });
      if (failure === "already_checked_in") {
        fail("already-exists", "Praktikan sudah absen di sesi ini.", failure);
      }
      if (failure)
        fail("failed-precondition", "Izin Praktikan sudah disetujui.", failure);
      return {
        response: {
          attendanceId: payload.id,
          punctuality: payload.punctuality,
        },
        session,
        nowIso,
      };
    });
    await tellStudent(
      "attendance_manual",
      studentId,
      { sessionId },
      result.session,
      result.nowIso,
    );
    return result.response;
  }

  async function readRecord(tx, sessionId, studentId) {
    const ref = attendance.doc(`${sessionId}_${studentId}`);
    const fineRef = fines.doc(fineIdOf(sessionId, studentId));
    const [snap, fineSnap] = await Promise.all([tx.get(ref), tx.get(fineRef)]);
    if (!snap.exists) fail("not-found", "Praktikan belum absen di sesi ini.");
    return {
      ref,
      record: snap.data(),
      fineRef,
      fine: fineSnap.exists ? fineSnap.data() : null,
    };
  }

  function waiveIfUnpaid(tx, fineRef, fine, reason, uid, nowIso) {
    const patch = waivePatch(fine, reason, uid, nowIso);
    if (patch) tx.update(fineRef, patch);
  }

  /** Batalkan absen selama sesi dibuka; dendanya ikut dibebaskan (asumsi 30). */
  async function cancelAttendance(uid, body) {
    await requireAssistant(uid);
    const { sessionId, studentId, reason } = input(body);
    return db.runTransaction(async (tx) => {
      const session = await sessionFor(tx, uid, sessionId);
      requireOpen(session);
      const { ref, fineRef, fine } = await readRecord(tx, sessionId, studentId);
      const nowIso = new Date(now()).toISOString();
      tx.delete(ref);
      waiveIfUnpaid(
        tx,
        fineRef,
        fine,
        WAIVE_REASONS.attendanceCancelled,
        uid,
        nowIso,
      );
      tx.set(db.collection("attendance_corrections").doc(), {
        sessionId,
        studentId,
        action: "cancel",
        reason,
        by: uid,
        at: nowIso,
      });
      return { sessionId, studentId };
    });
  }

  /** Koreksi tepat waktu ↔ terlambat; denda mengikuti hasil koreksi. */
  async function correctAttendance(uid, body) {
    await requireAssistant(uid);
    const { sessionId, studentId, reason } = input(body);
    const punctuality = text(body?.punctuality);
    if (punctuality !== "ontime" && punctuality !== "late") {
      fail("invalid-argument", "Status koreksi tidak valid.");
    }
    return db.runTransaction(async (tx) => {
      const session = await sessionFor(tx, uid, sessionId);
      requireOpen(session);
      const { ref, record, fineRef, fine } = await readRecord(
        tx,
        sessionId,
        studentId,
      );
      if (record.punctuality === punctuality) {
        fail("failed-precondition", "Status absen sudah sesuai.");
      }
      const nowIso = new Date(now()).toISOString();
      const minutesLate =
        punctuality === "late" ? Math.max(1, record.minutesLate || 0) : 0;
      tx.update(ref, {
        punctuality,
        minutesLate,
        correctedBy: uid,
        correctionReason: reason,
        correctedAt: nowIso,
      });
      if (punctuality === "ontime") {
        waiveIfUnpaid(
          tx,
          fineRef,
          fine,
          WAIVE_REASONS.attendanceCorrected,
          uid,
          nowIso,
        );
      } else if (!fine || fine.status === "waived") {
        tx.set(
          fineRef,
          fineFor({
            sessionId,
            session,
            attendance: { ...record, id: ref.id },
            amount: fineAmount,
            nowIso,
          }),
        );
      }
      tx.set(db.collection("attendance_corrections").doc(), {
        sessionId,
        studentId,
        action: "correct",
        from: record.punctuality,
        to: punctuality,
        reason,
        by: uid,
        at: nowIso,
      });
      return { sessionId, studentId, punctuality };
    });
  }

  /** Izin manual langsung disetujui, tanpa klasifikasi AI (asumsi 38). */
  async function createManualLeave(uid, body) {
    await requireAssistant(uid);
    const { sessionId, studentId, reason } = input(body);
    const studentSnap = await users.doc(studentId).get();
    if (!studentSnap.exists || studentSnap.get("role") !== "student") {
      fail("not-found", "Praktikan tidak ditemukan.");
    }
    const student = studentSnap.data();
    const result = await db.runTransaction(async (tx) => {
      const session = await sessionFor(tx, uid, sessionId);
      const id = `${sessionId}_${studentId}`;
      const [leaveSnap, attendanceSnap] = await Promise.all([
        tx.get(leaves.doc(id)),
        tx.get(attendance.doc(id)),
      ]);
      const error = manualLeaveError({
        session,
        existingLeave: leaveSnap.exists ? leaveSnap.data() : null,
        hasAttendance: attendanceSnap.exists,
        studentId,
        nowMs: now(),
      });
      if (error) fail("failed-precondition", error);
      const nowIso = new Date(now()).toISOString();
      tx.set(leaves.doc(id), {
        sessionId,
        studentId,
        studentName: student.displayName || "",
        ...(student.nim ? { studentNim: student.nim } : {}),
        courseName: session.courseName ?? "",
        reason,
        status: "approved",
        manual: true,
        aiPrediction: null,
        createdAt: nowIso,
        reviewedBy: uid,
        reviewedAt: nowIso,
      });
      return { response: { leaveId: id }, session, nowIso };
    });
    await tellStudent(
      "leave_manual",
      studentId,
      { leaveId: result.response.leaveId },
      result.session,
      result.nowIso,
    );
    return result.response;
  }

  /** Tandai izin menunggu yang melewati 1×24 jam setelah sesi sebagai kedaluwarsa. */
  async function expireLeaves() {
    const pending = await leaves.where("status", "==", "pending").get();
    if (pending.empty) return 0;
    const sessionIds = [
      ...new Set(pending.docs.map((d) => text(d.get("sessionId")))),
    ].filter(Boolean);
    const sessionById = new Map();
    for (let i = 0; i < sessionIds.length; i += MAX_IN) {
      const refs = sessionIds
        .slice(i, i + MAX_IN)
        .map((id) => sessions.doc(id));
      for (const snap of await db.getAll(...refs)) {
        if (snap.exists) sessionById.set(snap.id, snap.data());
      }
    }
    const nowMs = now();
    const nowIso = new Date(nowMs).toISOString();
    let expired = 0;
    for (const doc of pending.docs) {
      const session = sessionById.get(text(doc.get("sessionId")));
      if (!expireLeavePatch(doc.data(), session, nowMs, nowIso)) continue;
      const didExpire = await db.runTransaction(async (tx) => {
        const fresh = await tx.get(doc.ref);
        const patch = expireLeavePatch(fresh.data(), session, nowMs, nowIso);
        if (patch) tx.update(doc.ref, patch);
        return Boolean(patch);
      });
      if (didExpire) expired += 1;
    }
    return expired;
  }

  return {
    actions: {
      cancelAttendance,
      correctAttendance,
      createManualLeave,
      manualCheckIn,
    },
    expireLeaves,
  };
}
