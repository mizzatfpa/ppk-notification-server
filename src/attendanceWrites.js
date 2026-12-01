import { autoCancelLeavePatch, fineFor, fineIdOf } from "./attendanceRules.js";

/**
 * Tulis satu absen di dalam transaction: denda bila terlambat dan pembatalan
 * izin yang menunggu ikut dalam proses yang sama (asumsi 35, 42). Semua baca
 * terjadi sebelum tulis. Mengembalikan alasan gagal, atau null bila tertulis.
 */
export async function commitAttendance(tx, db, { sessionId, session, payload, fineAmount, nowIso }) {
  const attendanceRef = db.collection("attendance").doc(payload.id);
  const leaveRef = db.collection("leave_requests").doc(payload.id);
  const fineRef = db.collection("fines").doc(fineIdOf(sessionId, payload.studentId));
  const [existing, leaveSnap, fineSnap] = await Promise.all([
    tx.get(attendanceRef),
    tx.get(leaveRef),
    tx.get(fineRef),
  ]);
  if (existing.exists) return "already_checked_in";
  const leave = leaveSnap.exists ? leaveSnap.data() : null;
  if (leave?.status === "approved") return "leave_approved";

  tx.set(attendanceRef, payload);
  const leavePatch = autoCancelLeavePatch(leave, nowIso);
  if (leavePatch) tx.update(leaveRef, leavePatch);
  // Satu keterlambatan tepat satu denda: ID deterministik, tidak menimpa yang ada.
  if (payload.punctuality === "late" && !fineSnap.exists) {
    tx.set(fineRef, fineFor({ sessionId, session, attendance: payload, amount: fineAmount, nowIso }));
  }
  return null;
}
