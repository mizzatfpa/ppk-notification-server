import { fail } from "./backendActions.js";
import {
  CLASH_LOOKBACK_MS,
  clashMessage,
  findClashes,
  meetingTimeError,
  replacementError,
  rescheduleError,
  weeklyMeetings,
} from "./scheduleRules.js";

const text = (value) => (typeof value === "string" ? value.trim() : "");
const list = (value) =>
  Array.isArray(value) ? value.filter((v) => typeof v === "string" && v) : [];
const docId = (value) => {
  const id = text(value);
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
    fail("invalid-argument", "ID dokumen tidak valid.");
  }
  return id;
};
const isoMs = (value) => Date.parse(text(value));

/**
 * Penulisan jadwal lewat worker: pola mingguan, geser, dan sesi pengganti.
 * Cek bentrok membaca sesi di rentang waktu yang sama di dalam transaction,
 * sehingga dua permintaan bersamaan tidak bisa sama-sama lolos.
 */
export function createScheduleActions({ db, now = () => Date.now() }) {
  const users = db.collection("users");
  const labs = db.collection("labs");
  const classes = db.collection("classes");
  const sessions = db.collection("sessions");
  const patterns = db.collection("schedule_patterns");

  async function actorOf(uid) {
    const snap = await users.doc(uid).get();
    const role = snap.exists ? snap.get("role") : null;
    if (role !== "assistant" && role !== "lab_assistant") {
      fail("permission-denied", "Hanya asisten yang dapat mengubah jadwal.");
    }
    return { uid, isAslab: role === "lab_assistant" };
  }

  async function aslabIds() {
    const snap = await users.where("role", "==", "lab_assistant").get();
    return snap.docs.map((doc) => doc.id);
  }

  async function readClass(tx, classId, actor) {
    const snap = await tx.get(classes.doc(classId));
    if (!snap.exists) fail("not-found", "Kelas tidak ditemukan.", "class_not_found");
    const data = { id: snap.id, ...snap.data() };
    if (!actor.isAslab && !list(data.assistantIds).includes(actor.uid)) {
      fail("permission-denied", "Kamu bukan Asprak kelas ini.");
    }
    return data;
  }

  async function readLab(tx, labId) {
    const snap = await tx.get(labs.doc(labId));
    if (!snap.exists || snap.get("isActive") === false) {
      fail("failed-precondition", "Lab tidak ditemukan atau tidak aktif.");
    }
    return { id: snap.id, ...snap.data() };
  }

  async function sessionsBetween(tx, fromMs, toMs) {
    const snap = await tx.get(
      sessions
        .where("startsAtMs", ">=", fromMs - CLASH_LOOKBACK_MS)
        .where("startsAtMs", "<", toMs),
    );
    return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
  }

  function sessionDoc(cls, lab, meeting, actorUid, extra = {}) {
    return {
      classId: cls.id,
      courseCode: text(cls.courseCode),
      courseName: text(cls.courseName),
      groupName: text(cls.groupName),
      participantIds: list(cls.participantIds),
      assistantIds: list(cls.assistantIds),
      labId: lab.id,
      lab: text(lab.name),
      startsAt: new Date(meeting.startsAtMs).toISOString(),
      endsAt: new Date(meeting.endsAtMs).toISOString(),
      startsAtMs: meeting.startsAtMs,
      endsAtMs: meeting.endsAtMs,
      status: "scheduled",
      openedAt: null,
      closedAt: null,
      createdBy: actorUid,
      createdAt: new Date(now()).toISOString(),
      ...extra,
    };
  }

  function requireNoClash(candidate, existing, ignored) {
    const clashes = findClashes(candidate, existing, ignored);
    if (clashes.length) fail("failed-precondition", clashMessage(clashes), "clash");
  }

  /** Aslab membuat pola mingguan; pertemuan yang bentrok ditolak satu per satu. */
  async function createSchedulePattern(uid, body) {
    const actor = await actorOf(uid);
    if (!actor.isAslab) {
      fail("permission-denied", "Hanya Aslab yang dapat membuat pola jadwal.");
    }
    const classId = docId(body?.classId);
    const generated = weeklyMeetings({
      firstDate: body?.firstDate,
      startHour: body?.startHour,
      endHour: body?.endHour,
      count: body?.meetingCount,
    });
    if (generated.error) fail("invalid-argument", generated.error);
    const { meetings } = generated;
    const ignored = await aslabIds();

    return db.runTransaction(async (tx) => {
      const cls = await readClass(tx, classId, actor);
      const labId = text(body?.labId) || text(cls.labId);
      if (!labId) fail("failed-precondition", "Tentukan lab tetap kelas dulu.");
      const lab = await readLab(tx, docId(labId));
      const existing = await sessionsBetween(
        tx,
        meetings[0].startsAtMs,
        meetings.at(-1).endsAtMs,
      );

      const patternRef = patterns.doc();
      const created = [];
      const rejected = [];
      for (const meeting of meetings) {
        const data = sessionDoc(cls, lab, meeting, uid, {
          patternId: patternRef.id,
          meetingNumber: meeting.meetingNumber,
        });
        const clashes = findClashes(data, existing, ignored);
        if (clashes.length) {
          rejected.push({
            meetingNumber: meeting.meetingNumber,
            startsAt: data.startsAt,
            message: clashMessage(clashes),
          });
          continue;
        }
        const ref = sessions.doc();
        tx.set(ref, data);
        // Pertemuan berikutnya pada pola yang sama ikut dicek terhadap ini.
        existing.push({ id: ref.id, ...data });
        created.push(ref.id);
      }
      tx.set(patternRef, {
        classId,
        labId: lab.id,
        firstDate: text(body.firstDate),
        startHour: body.startHour,
        endHour: body.endHour,
        meetingCount: meetings.length,
        createdBy: uid,
        createdAt: new Date(now()).toISOString(),
      });
      return { patternId: patternRef.id, created, rejected };
    });
  }

  function meetingFrom(body) {
    const meeting = {
      startsAtMs: isoMs(body?.startsAt),
      endsAtMs: isoMs(body?.endsAt),
    };
    const error = meetingTimeError(meeting);
    if (error) fail("invalid-argument", error);
    return meeting;
  }

  /** Geser satu pertemuan: waktu dan/atau lab, tanpa bentrok (asumsi 17). */
  async function rescheduleSession(uid, body) {
    const actor = await actorOf(uid);
    const sessionId = docId(body?.sessionId);
    const meeting = meetingFrom(body);
    const ignored = await aslabIds();

    return db.runTransaction(async (tx) => {
      const ref = sessions.doc(sessionId);
      const snap = await tx.get(ref);
      const session = snap.exists ? { id: snap.id, ...snap.data() } : null;
      const error = rescheduleError(session, now());
      if (error) fail("failed-precondition", error, "invalid_status");
      const cls = await readClass(tx, text(session.classId), actor);
      const lab = await readLab(
        tx,
        docId(text(body?.labId) || text(session.labId) || text(cls.labId)),
      );
      const existing = await sessionsBetween(tx, meeting.startsAtMs, meeting.endsAtMs);
      const next = { ...session, ...meeting, labId: lab.id };
      requireNoClash(next, existing, ignored);
      tx.update(ref, {
        labId: lab.id,
        lab: text(lab.name),
        startsAt: new Date(meeting.startsAtMs).toISOString(),
        endsAt: new Date(meeting.endsAtMs).toISOString(),
        startsAtMs: meeting.startsAtMs,
        endsAtMs: meeting.endsAtMs,
        rescheduledFrom: session.startsAt,
        rescheduledBy: uid,
        updatedAt: new Date(now()).toISOString(),
      });
      return { sessionId };
    });
  }

  /** Satu sesi pengganti untuk pertemuan yang dibatalkan atau terlewat (asumsi 19). */
  async function createReplacementSession(uid, body) {
    const actor = await actorOf(uid);
    const originalId = docId(body?.sessionId);
    const meeting = meetingFrom(body);
    if (meeting.startsAtMs <= now()) {
      fail("invalid-argument", "Sesi pengganti harus dijadwalkan di masa depan.");
    }
    const ignored = await aslabIds();

    return db.runTransaction(async (tx) => {
      const originalRef = sessions.doc(originalId);
      const snap = await tx.get(originalRef);
      const original = snap.exists ? { id: snap.id, ...snap.data() } : null;
      const error = replacementError(original);
      if (error) fail("failed-precondition", error, "invalid_status");
      const cls = await readClass(tx, text(original.classId), actor);
      const lab = await readLab(
        tx,
        docId(text(body?.labId) || text(cls.labId) || text(original.labId)),
      );
      const existing = await sessionsBetween(tx, meeting.startsAtMs, meeting.endsAtMs);
      const ref = sessions.doc();
      const data = sessionDoc(cls, lab, meeting, uid, {
        replacesSessionId: originalId,
        ...(original.patternId ? { patternId: original.patternId } : {}),
        ...(original.meetingNumber ? { meetingNumber: original.meetingNumber } : {}),
        ...(original.title ? { title: original.title } : {}),
      });
      requireNoClash({ ...data, id: ref.id }, existing, ignored);
      tx.set(ref, data);
      tx.update(originalRef, { replacementSessionId: ref.id });
      return { sessionId: ref.id };
    });
  }

  return { createReplacementSession, createSchedulePattern, rescheduleSession };
}
