/**
 * Pembanding waktu Firestore untuk Timestamp maupun Date (dipakai tests).
 */
function sameInstant(left, right) {
  if (typeof left.isEqual === "function") return left.isEqual(right);
  if (typeof left.toMillis === "function")
    return left.toMillis() === right.toMillis();
  if (left instanceof Date && right instanceof Date)
    return left.getTime() === right.getTime();
  return false;
}

/**
 * Query yang dipersempit bisa melaporkan dokumen lama sebagai `added` ketika
 * statusnya masuk kembali ke hasil query. Hanya dokumen yang benar-benar baru
 * (createTime == updateTime) yang boleh memicu notifikasi "dibuat".
 */
export function isNewDocument(change) {
  const created = change.doc.createTime;
  const updated = change.doc.updateTime;
  if (!created || !updated) return true;
  return sameInstant(created, updated);
}

/** Kunci baca bersama untuk pemeriksaan kelayakan antrean push. */
export function eligibilityKey(job) {
  if (job.sessionId) return `sessions/${job.sessionId}`;
  if (job.leaveId) return `leave_requests/${job.leaveId}`;
  if (job.fineId) return `fines/${job.fineId}`;
  return null;
}

const includes = (list, uid) => Array.isArray(list) && list.includes(uid);
// Notifikasi jadwal juga dikirim ke Aslab, yang tidak tercantum di sesi.
const ASLAB_SESSION_TYPES = new Set(["schedule_changed", "session_cancelled"]);
const FINE_STATUS_BY_TYPE = {
  fine_issued: "unpaid",
  fine_waived: "waived",
  payment_success: "paid",
  payment_failed: "unpaid",
};

/**
 * Push yang tertunda dikirim hanya bila dokumen sumbernya masih cocok dengan
 * isi notifikasi. `data` null bila dokumen sudah dihapus.
 */
export function stillEligibleFor(job, data) {
  if (job.sessionId) {
    if (!data) return false;
    if (job.type === "session_opened")
      return data.status === "open" && includes(data.participantIds, job.uid);
    if (job.type === "session_cancelled" && data.status !== "cancelled")
      return false;
    return (
      includes(data.participantIds, job.uid) ||
      ASLAB_SESSION_TYPES.has(job.type)
    );
  }
  if (job.leaveId) {
    if (!data) return false;
    if (job.type === "leave_submitted") return data.status === "pending";
    return (
      data.studentId === job.uid &&
      ["approved", "rejected"].includes(data.status)
    );
  }
  if (job.fineId) {
    if (!data || data.studentId !== job.uid) return false;
    const status = FINE_STATUS_BY_TYPE[job.type];
    return !status || data.status === status;
  }
  return true;
}
