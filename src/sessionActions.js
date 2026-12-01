export const OPEN_EARLY_MS = 15 * 60_000;
export const LATE_CHECK_IN_MS = 10 * 60_000;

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

  if (
    actorUid &&
    openSessions.some(
      (other) =>
        other &&
        other.id !== session.id &&
        other.status === "open" &&
        (values(other.assistantIds).includes(actorUid) ||
          other.assistantUid === actorUid),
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

/** Sesi open ditutup setelah toleransi presensi 10 menit dari endsAt. */
export function closeExpiredSession(session, nowMs = Date.now()) {
  if (!session || session.status !== "open") return null;
  const ends =
    typeof session.endsAtMs === "number"
      ? session.endsAtMs
      : Date.parse(session.endsAt);
  if (!Number.isFinite(ends) || ends + LATE_CHECK_IN_MS > nowMs) return null;
  return { status: "closed", closedAt: new Date(nowMs).toISOString() };
}

/** ID sesi yang sudah waktunya ditutup otomatis dari pasangan [id, data]. */
export function dueSessionIds(entries, nowMs = Date.now()) {
  const ids = [];
  for (const [id, session] of entries) {
    if (closeExpiredSession(session, nowMs)) ids.push(id);
  }
  return ids;
}

export function sessionRoster(session, labId, assignments) {
  const participantIds = new Set(values(session.participantIds));
  const assistantIds = new Set(values(session.assistantIds));
  for (const assignment of assignments) {
    if (assignment.assignmentType === "participant") {
      if (assignment.labId === labId) participantIds.add(assignment.userId);
      else participantIds.delete(assignment.userId);
    } else if (
      assignment.assignmentType === "assistant" &&
      assignment.labId === labId
    ) {
      assistantIds.add(assignment.userId);
    }
  }
  return {
    participantIds: [...participantIds],
    assistantIds: [...assistantIds],
  };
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
