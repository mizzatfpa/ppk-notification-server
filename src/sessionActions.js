export const OPEN_EARLY_MS = 15 * 60_000;

const values = (value) => (Array.isArray(value) ? value : []);

/**
 * Patch pembuka sesi. Murni supaya bisa diuji tanpa Firestore dan dipakai
 * di dalam transaction Admin SDK.
 */
export function openSessionPatch(
  session,
  nowMs = Date.now(),
  openSessions = [],
  actorUid = "",
  actorIsAslab = false,
) {
  if (!session) return { error: "session_not_found" };
  if (session.status !== "scheduled") return { error: "invalid_status" };

  const starts =
    typeof session.startsAtMs === "number"
      ? session.startsAtMs
      : Date.parse(session.startsAt);
  const ends =
    typeof session.endsAtMs === "number"
      ? session.endsAtMs
      : Date.parse(session.endsAt);
  if (
    !Number.isFinite(starts) ||
    !Number.isFinite(ends) ||
    nowMs < starts - OPEN_EARLY_MS ||
    nowMs > ends
  ) {
    return { error: "outside_window" };
  }

  // Aslab membuka atas nama Asprak: batas satu sesi terbuka berlaku untuk
  // Asprak kelas, bukan untuk Aslab yang mengelola semua kelas.
  const limitedUids = actorIsAslab
    ? values(session.assistantIds).filter((id) => id !== actorUid)
    : [actorUid].filter(Boolean);
  if (
    openSessions.some(
      (other) =>
        other &&
        other.id !== session.id &&
        other.status === "open" &&
        limitedUids.some(
          (uid) =>
            values(other.assistantIds).includes(uid) ||
            other.assistantUid === uid,
        ),
    )
  ) {
    return { error: "active_session_conflict" };
  }

  return {
    patch: {
      status: "open",
      openedAt: new Date(nowMs).toISOString(),
      closedAt: null,
    },
  };
}

/**
 * Pada jam selesai: sesi open ditutup, sesi yang tidak pernah dibuka menjadi
 * terlewat (`missed`) agar muncul di dashboard Aslab untuk dibuatkan pengganti.
 */
export function closeExpiredSession(session, nowMs = Date.now()) {
  if (session?.status !== "open" && session?.status !== "scheduled") {
    return null;
  }
  const ends =
    typeof session.endsAtMs === "number"
      ? session.endsAtMs
      : Date.parse(session.endsAt);
  if (!Number.isFinite(ends) || ends > nowMs) return null;
  const at = new Date(nowMs).toISOString();
  return session.status === "open"
    ? { status: "closed", closedAt: at }
    : { status: "missed", missedAt: at };
}

/** ID sesi yang sudah waktunya ditutup otomatis dari pasangan [id, data]. */
export function dueSessionIds(entries, nowMs = Date.now()) {
  const ids = [];
  for (const [id, session] of entries) {
    if (closeExpiredSession(session, nowMs)) ids.push(id);
  }
  return ids;
}

export const DEFAULT_TOLERANCE_MINUTES = 15;
export const MAX_TOLERANCE_MINUTES = 30;

/** Toleransi kelas yang sah: bilangan bulat 0-30, selain itu default 15. */
export function classToleranceMinutes(value) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_TOLERANCE_MINUTES
    ? value
    : DEFAULT_TOLERANCE_MINUTES;
}

/**
 * Batas tepat waktu = (yang lebih akhir antara jam jadwal dan jam sesi
 * dibuka) + toleransi (proses bisnis asumsi 26).
 */
export function onTimeDeadlineMs(session) {
  const starts =
    typeof session.startsAtMs === "number"
      ? session.startsAtMs
      : Date.parse(session.startsAt);
  const opened = session.openedAt ? Date.parse(session.openedAt) : Number.NaN;
  const base = Number.isFinite(opened) ? Math.max(starts, opened) : starts;
  return base + classToleranceMinutes(session.toleranceMinutes) * 60_000;
}

const ids = (value) => [
  ...new Set(values(value).filter((id) => typeof id === "string" && id)),
];

/**
 * Data kelas yang disalin ke sesi saat dibuka. Roster dan toleransi milik
 * kelas, jadi perubahan Aslab berlaku untuk sesi yang belum dibuka (proses
 * bisnis asumsi 25). Tanpa dokumen kelas, roster sesi dibiarkan.
 */
export function classSessionPatch(classData) {
  const toleranceMinutes = classToleranceMinutes(classData?.toleranceMinutes);
  if (!classData) return { toleranceMinutes };
  return {
    participantIds: ids(classData.participantIds),
    assistantIds: ids(classData.assistantIds),
    toleranceMinutes,
  };
}
