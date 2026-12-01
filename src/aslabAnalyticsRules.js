/**
 * Agregasi presensi Aslab (#85). Fungsi murni yang dipakai endpoint Node agar
 * dokumen `attendance` tidak dibaca langsung oleh klien (firestore.rules
 * membatasi akses ke asprak penanggung jawab sesi).
 */

const DEFAULT_TOLERANCE_MINUTES = 15;
const PREVIEW_LIMIT = 3;
// Asumsi 31: sesi dibatalkan atau terlewat tidak dihitung dalam rekap.
const UNCOUNTED_STATUSES = new Set(["cancelled", "missed"]);
const TREND_LIMIT = 7;

const str = (value) => (typeof value === "string" ? value : "");
const list = (value) =>
  Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
const time = (value) => {
  const parsed = Date.parse(str(value));
  return Number.isFinite(parsed) ? parsed : 0;
};

function evaluatePunctuality(sessionStartsAt, checkedInAt, toleranceMinutes) {
  const tolerance =
    Number.isFinite(toleranceMinutes) && toleranceMinutes >= 0
      ? toleranceMinutes
      : DEFAULT_TOLERANCE_MINUTES;
  const deadline = time(sessionStartsAt) + tolerance * 60_000;
  const checked = time(checkedInAt);
  if (checked <= deadline) return { status: "ontime", minutesLate: 0 };
  return {
    status: "late",
    minutesLate: Math.max(1, Math.ceil((checked - deadline) / 60_000)),
  };
}

/** Rekap satu sesi: hadir tepat waktu, terlambat, izin disetujui, atau absen. */
export function buildAslabRoster({ session, attendees, leaves }) {
  const participantIds = list(session.participantIds);
  const allIds = [
    ...new Set([
      ...participantIds,
      ...attendees.map((item) => str(item.studentId)),
      ...leaves.map((item) => str(item.studentId)),
    ]),
  ].filter(Boolean);

  const entries = allIds.map((studentId) => {
    const attendee = attendees.find((item) => str(item.studentId) === studentId);
    const leave = leaves.find((item) => str(item.studentId) === studentId);
    const approved = str(leave?.status) === "approved";
    const status = approved
      ? "excused"
      : attendee
        ? "present"
        : "absent";
    const punctuality =
      status === "present" && attendee
        ? evaluatePunctuality(
            str(session.startsAt),
            str(attendee.checkedInAt),
            session.toleranceMinutes,
          )
        : null;

    return {
      studentId,
      studentName:
        str(attendee?.studentName) ||
        str(leave?.studentName) ||
        `Praktikan (${studentId})`,
      studentNim: str(attendee?.studentNim) || str(leave?.studentNim) || null,
      status,
      checkedInAt: str(attendee?.checkedInAt) || null,
      punctuality: punctuality?.status ?? null,
      minutesLate: punctuality?.minutesLate ?? 0,
      leaveStatus: str(leave?.status) || null,
      leaveReason: str(leave?.reason) || null,
    };
  });

  entries.sort((a, b) => {
    const order = { present: 0, excused: 1, absent: 2 };
    return (
      order[a.status] - order[b.status] || a.studentName.localeCompare(b.studentName)
    );
  });

  const ontimeCount = entries.filter((entry) => entry.punctuality === "ontime").length;
  const lateCount = entries.filter((entry) => entry.punctuality === "late").length;
  const excusedCount = entries.filter((entry) => entry.status === "excused").length;
  const absentCount = entries.filter((entry) => entry.status === "absent").length;

  return {
    entries,
    summary: {
      total: entries.length,
      presentCount: ontimeCount + lateCount,
      ontimeCount,
      lateCount,
      excusedCount,
      absentCount,
    },
  };
}

const emptyCounts = () => ({
  ontime: 0,
  late: 0,
  excused: 0,
  absent: 0,
  present: 0,
});

function addCounts(target, summary) {
  target.ontime += summary.ontimeCount;
  target.late += summary.lateCount;
  target.excused += summary.excusedCount;
  target.absent += summary.absentCount;
  target.present += summary.presentCount;
}

/**
 * Ringkasan lintas sesi: total, tren per hari, dan kartu per laboratorium.
 * `range` dipakai untuk membatasi tren pada periode yang diminta klien.
 */
export function buildAslabAnalytics({ sessions, attendance, leaves, labs, classes, range }) {
  const labById = new Map(labs.map((lab) => [str(lab.id), lab]));
  const classById = new Map(classes.map((cls) => [str(cls.id), cls]));
  const attendanceBySession = new Map();
  const leavesBySession = new Map();
  const put = (map, id, item) => {
    const key = str(id);
    const items = map.get(key) ?? [];
    items.push(item);
    map.set(key, items);
  };
  for (const item of attendance) put(attendanceBySession, item.sessionId, item);
  for (const item of leaves) put(leavesBySession, item.sessionId, item);

  const totals = emptyCounts();
  const trendByDay = new Map();
  const byLab = new Map();

  const sessionSummaries = sessions.map((session) => {
    const cls = classById.get(str(session.classId));
    const labId = str(session.labId) || str(cls?.labId);
    const lab = labById.get(labId);
    const { entries, summary } = buildAslabRoster({
      session,
      attendees: attendanceBySession.get(str(session.id)) ?? [],
      leaves: leavesBySession.get(str(session.id)) ?? [],
    });
    const counted = !UNCOUNTED_STATUSES.has(str(session.status));
    if (counted) {
      addCounts(totals, summary);
      const day = str(session.startsAt).slice(0, 10);
      const dayCounts = trendByDay.get(day) ?? emptyCounts();
      addCounts(dayCounts, summary);
      trendByDay.set(day, dayCounts);
    }

    const assistantIds = [
      ...new Set([...list(session.assistantIds), ...list(cls?.assistantIds)]),
    ];
    const attendeePreview = entries
      .filter((entry) => entry.status === "present")
      .slice(0, PREVIEW_LIMIT)
      .map((entry) => entry.studentName);

    const item = {
      id: str(session.id),
      labId: labId || null,
      labName: str(lab?.name) || str(session.lab) || "Lab belum ditetapkan",
      building: str(lab?.building) || null,
      courseName: str(session.courseName),
      groupName: str(session.groupName),
      startsAt: str(session.startsAt),
      endsAt: str(session.endsAt),
      status: str(session.status),
      assistantIds,
      participantCount: summary.total,
      ontime: summary.ontimeCount,
      late: summary.lateCount,
      excused: summary.excusedCount,
      absent: summary.absentCount,
      attendeePreview,
    };

    const group = byLab.get(labId) ?? {
      labId,
      labName: item.labName,
      building: item.building,
      sessionCount: 0,
      assistantIds: [],
      studentPreview: [],
      totals: emptyCounts(),
      sessions: [],
    };
    group.sessionCount += 1;
    group.assistantIds = [...new Set([...group.assistantIds, ...assistantIds])];
    group.studentPreview = [
      ...new Set([...group.studentPreview, ...attendeePreview]),
    ].slice(0, PREVIEW_LIMIT);
    if (counted) addCounts(group.totals, summary);
    group.sessions.push(item);
    byLab.set(labId, group);
  });

  const labsSummary = [...byLab.values()]
    .map((group) => ({
      ...group,
      sessions: group.sessions.sort((a, b) => time(b.startsAt) - time(a.startsAt)),
    }))
    .sort(
      (a, b) =>
        b.sessionCount - a.sessionCount || a.labName.localeCompare(b.labName),
    );

  const trend = [...trendByDay.entries()]
    .filter(([day]) => {
      if (!range?.start || !range?.end) return true;
      const value = time(day);
      return value >= time(range.start) && value < time(range.end);
    })
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(-TREND_LIMIT)
    .map(([day, counts]) => ({ day, ...counts }));

  return {
    range: {
      start: str(range?.start),
      end: str(range?.end),
    },
    totals: { ...totals, sessions: sessions.length },
    trend,
    labs: labsSummary,
  };
}
