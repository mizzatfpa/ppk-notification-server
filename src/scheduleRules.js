// Aturan jadwal (proses bisnis asumsi 15–19). Murni agar bisa diuji tanpa
// Firestore; dipakai di dalam transaction oleh backendActions.

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** Jam operasional dihitung di WIB (UTC+7, tanpa DST); worker berjalan di UTC. */
const WIB_OFFSET_MS = 7 * HOUR_MS;
export const FIRST_HOUR = 7;
export const LAST_HOUR = 20;
export const MIN_HOURS = 1;
export const MAX_HOURS = 4;
export const MAX_MEETINGS = 16;
/** Geser paling lambat 1 jam sebelum jadwal lama (asumsi 17). */
export const RESCHEDULE_LEAD_MS = HOUR_MS;
/** Rentang baca sesi sebelum kandidat: sesi terpanjang tidak lebih dari ini. */
export const CLASH_LOOKBACK_MS = MAX_HOURS * HOUR_MS;

const INACTIVE = new Set(["cancelled", "missed"]);
const list = (value) =>
  Array.isArray(value) ? value.filter((v) => typeof v === "string" && v) : [];

export const CLASH_LABELS = {
  lab: "lab yang sama",
  asprak: "Asprak yang sama",
  class: "kelas yang sama",
  praktikan: "Praktikan yang sama",
};

/** Alasan penolakan waktu sesi, atau null bila valid. */
export function meetingTimeError({ startsAtMs, endsAtMs }) {
  if (!Number.isFinite(startsAtMs) || !Number.isFinite(endsAtMs)) {
    return "Waktu sesi tidak valid.";
  }
  if (startsAtMs % HOUR_MS !== 0 || endsAtMs % HOUR_MS !== 0) {
    return "Sesi harus dimulai dan berakhir tepat di awal jam.";
  }
  const hours = (endsAtMs - startsAtMs) / HOUR_MS;
  if (hours < MIN_HOURS || hours > MAX_HOURS) {
    return `Durasi sesi ${MIN_HOURS}–${MAX_HOURS} jam.`;
  }
  const localStart = startsAtMs + WIB_OFFSET_MS;
  const startHour = new Date(localStart).getUTCHours();
  const endHour = startHour + hours;
  if (startHour < FIRST_HOUR || endHour > LAST_HOUR) {
    return `Sesi hanya antara pukul ${FIRST_HOUR}.00 dan ${LAST_HOUR}.00.`;
  }
  return null;
}

/**
 * Pertemuan mingguan mulai `firstDate` (YYYY-MM-DD, WIB) pada jam yang sama.
 * Hari pada `firstDate` menjadi hari pola.
 */
export function weeklyMeetings({ firstDate, startHour, endHour, count }) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(firstDate ?? ""));
  if (!match) return { error: "Tanggal pertemuan pertama tidak valid." };
  if (!Number.isInteger(count) || count < 1 || count > MAX_MEETINGS) {
    return { error: `Jumlah pertemuan 1–${MAX_MEETINGS}.` };
  }
  if (!Number.isInteger(startHour) || !Number.isInteger(endHour)) {
    return { error: "Jam pola harus bilangan bulat." };
  }
  const midnightUtc = Date.UTC(+match[1], +match[2] - 1, +match[3]);
  const meetings = [];
  for (let i = 0; i < count; i += 1) {
    const day = midnightUtc + i * 7 * DAY_MS - WIB_OFFSET_MS;
    meetings.push({
      meetingNumber: i + 1,
      startsAtMs: day + startHour * HOUR_MS,
      endsAtMs: day + endHour * HOUR_MS,
    });
  }
  const error = meetingTimeError(meetings[0]);
  return error ? { error } : { meetings };
}

/**
 * Sesi aktif yang beririsan waktu dengan kandidat pada lab, Asprak, kelas,
 * atau Praktikan yang sama (asumsi 16). Aslab mengelola semua kelas, jadi
 * `ignoredAssistantIds` (uid Aslab) tidak dihitung sebagai Asprak.
 */
export function findClashes(candidate, sessions, ignoredAssistantIds = []) {
  const ignored = new Set(ignoredAssistantIds);
  const asprak = new Set(
    list(candidate.assistantIds).filter((id) => !ignored.has(id)),
  );
  const praktikan = new Set(list(candidate.participantIds));
  const clashes = [];
  for (const other of sessions) {
    if (!other || other.id === candidate.id || INACTIVE.has(other.status)) {
      continue;
    }
    if (
      !(other.startsAtMs < candidate.endsAtMs) ||
      !(candidate.startsAtMs < other.endsAtMs)
    ) {
      continue;
    }
    const reasons = [];
    if (candidate.labId && other.labId === candidate.labId) reasons.push("lab");
    if (list(other.assistantIds).some((id) => asprak.has(id))) {
      reasons.push("asprak");
    }
    if (candidate.classId && other.classId === candidate.classId) {
      reasons.push("class");
    }
    if (list(other.participantIds).some((id) => praktikan.has(id))) {
      reasons.push("praktikan");
    }
    if (reasons.length) {
      clashes.push({
        sessionId: other.id,
        courseName: other.courseName ?? "",
        groupName: other.groupName ?? "",
        startsAtMs: other.startsAtMs,
        reasons,
      });
    }
  }
  return clashes;
}

/** Kalimat penyebab bentrok untuk ditampilkan ke pengguna. */
export function clashMessage(clashes) {
  const [first] = clashes;
  if (!first) return "";
  const reasons = first.reasons.map((r) => CLASH_LABELS[r]).join(", ");
  const name = [first.courseName, first.groupName].filter(Boolean).join(" ");
  return `Bentrok dengan ${name || "sesi lain"} (${reasons}).`;
}

/** Syarat geser satu pertemuan (asumsi 17). */
export function rescheduleError(session, nowMs) {
  if (!session) return "Sesi tidak ditemukan.";
  if (session.status !== "scheduled") {
    return "Hanya sesi terjadwal yang bisa digeser.";
  }
  if (nowMs > session.startsAtMs - RESCHEDULE_LEAD_MS) {
    return "Sesi hanya bisa digeser paling lambat 1 jam sebelum jadwal.";
  }
  return null;
}

/** Syarat sesi pengganti: asal dibatalkan/terlewat dan belum diganti (asumsi 19). */
export function replacementError(original) {
  if (!original) return "Sesi asal tidak ditemukan.";
  if (!INACTIVE.has(original.status)) {
    return "Sesi pengganti hanya untuk sesi yang dibatalkan atau terlewat.";
  }
  if (original.replacementSessionId) {
    return "Pertemuan ini sudah memiliki sesi pengganti.";
  }
  return null;
}
