import { fail } from "./backendActions.js";
import {
  MAX_BULK_ITEMS,
  cohortOf,
  identifierOf,
  pendingPlacementId,
  splitIdentifiers,
  studentClassOf,
} from "./enrollmentRules.js";

const MAX_IN = 30;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Penempatan Praktikan dan undangan Asprak oleh Aslab. Admin SDK melewati
 * rules, jadi peran dicek ulang di sini.
 */
export function createEnrollmentActions({
  db,
  FieldValue,
  now = () => Date.now(),
}) {
  const users = db.collection("users");
  const classes = db.collection("classes");
  const sessions = db.collection("sessions");
  const pending = db.collection("pending_placements");
  const invites = db.collection("assistant_invites");

  async function requireAslab(uid) {
    const snap = await users.doc(uid).get();
    if (!snap.exists || snap.get("role") !== "lab_assistant") {
      fail("permission-denied", "Hanya Aslab yang dapat melakukan ini.");
    }
  }

  async function requireClass(classId) {
    if (typeof classId !== "string" || !ID_PATTERN.test(classId)) {
      fail("invalid-argument", "Kelas tidak valid.");
    }
    const snap = await classes.doc(classId).get();
    if (!snap.exists)
      fail("not-found", "Kelas tidak ditemukan.", "class_not_found");
  }

  /** Tambah Praktikan ke roster kelas dan sesi terjadwalnya (asumsi 14). */
  async function addToRoster(batch, classId, uids) {
    if (!uids.length) return;
    batch.update(classes.doc(classId), {
      participantIds: FieldValue.arrayUnion(...uids),
      updatedAt: new Date(now()).toISOString(),
    });
    const scheduled = await sessions
      .where("classId", "==", classId)
      .where("status", "==", "scheduled")
      .get();
    for (const session of scheduled.docs) {
      batch.update(session.ref, {
        participantIds: FieldValue.arrayUnion(...uids),
      });
    }
  }

  /** UID Praktikan per identitas (email atau NIM), dibaca per kelompok 30. */
  async function studentsByIdentifier(ids) {
    const found = new Map();
    for (const kind of ["email", "nim"]) {
      const values = ids.filter((id) => id.kind === kind).map((id) => id.value);
      for (let i = 0; i < values.length; i += MAX_IN) {
        const snap = await users
          .where(kind, "in", values.slice(i, i + MAX_IN))
          .get();
        for (const doc of snap.docs) {
          if (doc.get("role") === "student") found.set(doc.get(kind), doc.id);
        }
      }
    }
    return found;
  }

  async function studentsInGroup(body) {
    const studentClass = studentClassOf(body?.studentClass);
    const cohort = cohortOf(body?.cohort);
    if (!studentClass || !cohort) {
      fail("invalid-argument", "Isi kelas kuliah dan angkatan yang valid.");
    }
    const snap = await users
      .where("role", "==", "student")
      .where("studentClass", "==", studentClass)
      .where("cohort", "==", cohort)
      .get();
    return snap.docs.map((d) => d.id);
  }

  /**
   * Aslab menempatkan Praktikan ke kelas lewat daftar email/NIM, atau per
   * kelas kuliah + angkatan. Identitas yang belum terdaftar disimpan sebagai
   * penempatan menunggu (asumsi 11–12).
   */
  async function placeStudents(uid, body) {
    await requireAslab(uid);
    const classId = body?.classId;
    await requireClass(classId);
    const batch = db.batch();

    if (body?.studentClass !== undefined || body?.cohort !== undefined) {
      const uids = await studentsInGroup(body);
      await addToRoster(batch, classId, uids);
      await batch.commit();
      return { placed: uids.length, pending: 0, invalid: [] };
    }

    const { valid, invalid } = splitIdentifiers(body?.identifiers);
    if (!valid.length)
      fail("invalid-argument", "Isi minimal satu email atau NIM yang valid.");
    if (valid.length > MAX_BULK_ITEMS) {
      fail(
        "invalid-argument",
        `Maksimal ${MAX_BULK_ITEMS} Praktikan sekali tempat.`,
      );
    }
    const found = await studentsByIdentifier(valid);
    const uids = [...new Set(found.values())];
    await addToRoster(batch, classId, uids);
    const waiting = valid.filter((id) => !found.has(id.value));
    const nowIso = new Date(now()).toISOString();
    for (const id of waiting) {
      batch.set(pending.doc(pendingPlacementId(classId, id.value)), {
        classId,
        identifier: id.value,
        kind: id.kind,
        createdBy: uid,
        createdAt: nowIso,
      });
    }
    await batch.commit();
    return { placed: uids.length, pending: waiting.length, invalid };
  }

  /** Dipanggil Praktikan setelah registrasi: penempatan menunggu jadi aktif (asumsi 12). */
  async function claimPlacements(uid) {
    const snap = await users.doc(uid).get();
    if (!snap.exists || snap.get("role") !== "student") return { classIds: [] };
    const keys = [
      identifierOf(snap.get("email")),
      identifierOf(snap.get("nim")),
    ]
      .filter(Boolean)
      .map((id) => id.value);
    if (!keys.length) return { classIds: [] };
    const waiting = await pending.where("identifier", "in", keys).get();
    if (waiting.empty) return { classIds: [] };
    const batch = db.batch();
    const classIds = [...new Set(waiting.docs.map((d) => d.get("classId")))];
    const live = [];
    for (const classId of classIds) {
      if (!(await classes.doc(classId).get()).exists) continue;
      await addToRoster(batch, classId, [uid]);
      live.push(classId);
    }
    waiting.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
    return { classIds: live };
  }

  /** Undangan Asprak bulk lewat daftar email (asumsi 5). */
  async function inviteAssistants(uid, body) {
    await requireAslab(uid);
    const { valid, invalid } = splitIdentifiers(
      body?.emails,
      (id) => id.kind === "email",
    );
    if (!valid.length)
      fail("invalid-argument", "Isi minimal satu email yang valid.");
    if (valid.length > MAX_BULK_ITEMS) {
      fail(
        "invalid-argument",
        `Maksimal ${MAX_BULK_ITEMS} email sekali undang.`,
      );
    }
    const existing = await db.getAll(
      ...valid.map((id) => invites.doc(id.value)),
    );
    const fresh = valid.filter((_, i) => !existing[i].exists);
    const nowIso = new Date(now()).toISOString();
    const batch = db.batch();
    for (const id of fresh) {
      batch.set(invites.doc(id.value), {
        email: id.value,
        invitedBy: uid,
        invitedAt: nowIso,
      });
    }
    await batch.commit();
    return {
      invited: fresh.map((id) => id.value),
      alreadyInvited: valid.length - fresh.length,
      invalid,
    };
  }

  return { claimPlacements, inviteAssistants, placeStudents };
}
