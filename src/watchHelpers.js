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
