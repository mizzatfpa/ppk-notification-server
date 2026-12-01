// Aturan presensi, denda, dan izin (proses bisnis asumsi 26–45). Murni agar
// bisa diuji tanpa Firestore; dipakai di dalam transaction oleh worker.
import { onTimeDeadlineMs } from "./sessionActions.js";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** Asprak memutuskan atau membuat izin paling lambat 1×24 jam setelah sesi. */
export const LEAVE_DECISION_MS = DAY_MS;
/** Nominal denda tetap (asumsi 43); diubah lewat env FINE_AMOUNT. */
export const DEFAULT_FINE_AMOUNT = 10_000;
export const MAX_REASON_LENGTH = 300;

export const WAIVE_REASONS = {
  attendanceCancelled: "absen dibatalkan oleh Asprak",
  attendanceCorrected: "absen dikoreksi oleh Asprak",
};

export function fineAmountFrom(value) {
  const amount = Number(value);
  return Number.isInteger(amount) && amount > 0 ? amount : DEFAULT_FINE_AMOUNT;
}

export const fineIdOf = (sessionId, studentId) => `fine_${sessionId}_${studentId}`;

/** Alasan wajib untuk aksi manual Asprak, atau null bila tidak valid. */
export function reasonOf(value) {
  const reason = typeof value === "string" ? value.trim() : "";
  return reason && reason.length <= MAX_REASON_LENGTH ? reason : null;
}

/** Status ketepatan dari jam absen terhadap batas tepat waktu (asumsi 26–27). */
export function punctualityAt(session, atMs) {
  const deadline = onTimeDeadlineMs(session);
  const isLate = Number.isFinite(deadline) && atMs > deadline;
  return {
    punctuality: isLate ? "late" : "ontime",
    minutesLate: isLate ? Math.ceil((atMs - deadline) / MINUTE_MS) : 0,
  };
}

/** Denda baru untuk absen terlambat (asumsi 41–42). */
export function fineFor({ sessionId, session, attendance, amount, nowIso }) {
  return {
    id: fineIdOf(sessionId, attendance.studentId),
    studentId: attendance.studentId,
    studentName: attendance.studentName ?? "",
    sessionId,
    attendanceId: attendance.id,
    classId: session.classId ?? "",
    courseName: session.courseName ?? "",
    groupName: session.groupName ?? "",
    labId: session.labId ?? "",
    amount,
    status: "unpaid",
    createdAt: nowIso,
    waivedAt: null,
    waiveReason: null,
    paidAt: null,
    paymentOrderId: null,
  };
}

/** Patch pembebasan denda otomatis; null bila denda tidak lagi bisa dibebaskan. */
export function waivePatch(fine, reason, actorUid, nowIso) {
  if (!fine || fine.status !== "unpaid") return null;
  return {
    status: "waived",
    waivedAt: nowIso,
    waiveReason: reason,
    waivedBy: actorUid,
    updatedAt: nowIso,
  };
}

/** Izin yang menunggu dibatalkan otomatis saat Praktikan absen (asumsi 35). */
export function autoCancelLeavePatch(leave, nowIso) {
  if (!leave || leave.status !== "pending") return null;
  return { status: "cancelled", cancelledBy: "check_in", cancelledAt: nowIso };
}

/** Absen manual/koreksi hanya selama sesi dibuka (asumsi 29–30). */
export function openSessionError(session, nowMs) {
  if (!session) return "Sesi tidak ditemukan.";
  if (session.status !== "open") return "Sesi tidak sedang dibuka.";
  if (Number.isFinite(session.endsAtMs) && nowMs > session.endsAtMs) {
    return "Jam sesi sudah berakhir.";
  }
  return null;
}

/** Batas keputusan dan izin manual: 1×24 jam setelah sesi (asumsi 36–38). */
export function leaveDecisionOpen(session, nowMs) {
  return Number.isFinite(session?.endsAtMs) && nowMs <= session.endsAtMs + LEAVE_DECISION_MS;
}

/** Izin manual Asprak (asumsi 38); null bila boleh. */
export function manualLeaveError({ session, existingLeave, hasAttendance, studentId, nowMs }) {
  if (!session) return "Sesi tidak ditemukan.";
  if (session.status === "cancelled" || session.status === "missed") {
    return "Sesi ini tidak berlangsung.";
  }
  if (!leaveDecisionOpen(session, nowMs)) {
    return "Izin manual hanya sampai 1×24 jam setelah sesi berakhir.";
  }
  if (!(session.participantIds ?? []).includes(studentId)) {
    return "Praktikan tidak terdaftar di sesi ini.";
  }
  if (hasAttendance) return "Praktikan sudah absen di sesi ini.";
  if (existingLeave && ["approved", "rejected"].includes(existingLeave.status)) {
    return "Izin Praktikan untuk sesi ini sudah diputuskan.";
  }
  return null;
}

/** Izin menunggu yang melewati batas keputusan menjadi kedaluwarsa (asumsi 37). */
export function expireLeavePatch(leave, session, nowMs, nowIso) {
  if (!leave || leave.status !== "pending" || !session) return null;
  if (!Number.isFinite(session.endsAtMs) || leaveDecisionOpen(session, nowMs)) {
    return null;
  }
  return { status: "expired", expiredAt: nowIso };
}
