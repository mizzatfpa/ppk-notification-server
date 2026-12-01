import {
  buildAslabAnalytics,
  buildAslabRoster,
} from "./aslabAnalyticsRules.js";
import { paymentEvents } from "./pushEvents.js";
import {
  SESSION_ID_PATTERN,
  digest,
  finiteOrNull,
  isLeaveBlockingCheckIn,
  issueQrToken,
  mapMidtransStatus,
  matchingCourse,
  midtransAuth,
  midtransSignature,
  sessionRoster,
  text,
  toleranceForLab,
  validateQrCheckIn,
  values,
  verifyQrToken,
  withinCheckInWindow,
} from "./backendRules.js";

const MIDTRANS_SNAP_URL =
  "https://app.sandbox.midtrans.com/snap/v1/transactions";
const MIDTRANS_STATUS_URL = "https://api.sandbox.midtrans.com/v2";

const STATUS_BY_CODE = {
  unauthenticated: 401,
  "permission-denied": 403,
  "invalid-argument": 400,
  "not-found": 404,
  "failed-precondition": 409,
  "already-exists": 409,
  "resource-exhausted": 429,
  internal: 500,
};

export class ActionError extends Error {
  constructor(message, reason, status) {
    super(message);
    this.name = "ActionError";
    this.reason = reason;
    this.status = status;
  }
}

function fail(code, message, reason) {
  throw new ActionError(
    message,
    reason ?? code,
    STATUS_BY_CODE[code] ?? 400,
  );
}

const docId = (value) => {
  const id = text(value);
  if (!id || id.includes("/") || /^\.{1,2}$/.test(id) || id.length > 128) {
    fail("invalid-argument", "ID dokumen tidak valid.");
  }
  return id;
};

/** Firestore membatasi filter `in` sampai 30 nilai. */
function chunk(values, size = 30) {
  const groups = [];
  for (let i = 0; i < values.length; i += size) {
    groups.push(values.slice(i, i + size));
  }
  return groups;
}

const withId = (doc) => ({ id: doc.id, ...doc.data() });

async function readByField(ref, field, ids) {
  const snapshots = await Promise.all(
    chunk([...new Set(ids)].filter(Boolean)).map((idsChunk) =>
      ref.where(field, "in", idsChunk).get(),
    ),
  );
  return snapshots.flatMap((snap) => snap.docs.map(withId));
}

function uniqueById(items) {
  return [...new Map(items.map((item) => [item.id, item])).values()];
}

const qrFailureMessages = {
  invalid_qr: "Kode QR tidak valid atau sudah kedaluwarsa. Silakan scan ulang.",
  session_not_found: "Sesi tidak ditemukan.",
  invalid_status: "Sesi belum dibuka atau sudah ditutup.",
  outside_window:
    "Presensi hanya tersedia mulai 15 menit sebelum jadwal sampai 10 menit setelah sesi selesai.",
  not_participant: "Kamu tidak terdaftar pada kelas sesi ini.",
  lab_not_linked: "Sesi belum terhubung ke data lab.",
  lab_inactive: "Lab untuk sesi ini sedang tidak aktif.",
  location_unavailable: "Lokasi perangkat belum tersedia.",
  inaccurate_location: "Akurasi GPS terlalu rendah. Coba lagi di area lab.",
  outside_geofence: "Kamu berada di luar area laboratorium.",
  leave_approved: "Izin kamu sudah disetujui untuk sesi ini.",
};

function qrFailure(reason) {
  fail(
    "failed-precondition",
    qrFailureMessages[reason] ?? "Presensi tidak dapat diverifikasi.",
    reason,
  );
}

/**
 * Endpoint yang sebelumnya menjadi Cloud Functions. Semua pemeriksaan hak
 * akses diulang di sini karena Admin SDK melewati firestore.rules.
 */
export function createBackendActions({
  db,
  auth,
  FieldValue,
  qrSecret,
  midtransKey,
  notify = async () => {},
}) {
  const users = db.collection("users");
  const labs = db.collection("labs");
  const classes = db.collection("classes");
  const sessions = db.collection("sessions");
  const assignments = db.collection("labAssignments");
  const attendance = db.collection("attendance");
  const leaveRequests = db.collection("leave_requests");
  const fines = db.collection("fines");
  const transactions = db.collection("payment_transactions");

  async function requireRole(uid, roles, message) {
    const snap = await users.doc(uid).get();
    const role = snap.exists ? snap.get("role") : null;
    if (!roles.includes(role)) fail("permission-denied", message);
    return role;
  }

  async function requireAslab(uid) {
    const snap = await users.doc(uid).get();
    const actor = snap.exists ? { uid, ...snap.data() } : null;
    if (actor?.role !== "lab_assistant") {
      fail("permission-denied", "Hanya Aslab yang dapat melihat rekap ini.");
    }
    return actor;
  }

  function requireCourse(actor, courseId) {
    if (
      actor?.role !== "lab_assistant" ||
      !text(courseId) ||
      !values(actor.managedCourseIds).includes(courseId)
    ) {
      fail(
        "permission-denied",
        "Anda tidak ditugaskan pada mata kuliah ini.",
      );
    }
  }

  async function readLab(tx, actor, labId, active = true) {
    const ref = labs.doc(labId);
    const snap = await tx.get(ref);
    if (!snap.exists) fail("not-found", "Laboratorium tidak ditemukan.");
    const lab = snap.data();
    requireCourse(actor, lab.courseId);
    if (active && lab.isActive !== true) {
      fail("failed-precondition", "Laboratorium tujuan tidak aktif.");
    }
    return { ref, lab };
  }

  async function resolveUser(tx, identifier, role) {
    const value = text(identifier);
    if (!value || value.length > 254) {
      fail("invalid-argument", "Masukkan email atau NIM yang valid.");
    }
    if (value.includes("@")) {
      let account;
      try {
        account = await auth.getUserByEmail(value.toLowerCase());
      } catch (error) {
        if (
          error?.code === "auth/user-not-found" ||
          error?.code === "auth/invalid-email"
        ) {
          fail("not-found", "Akun dengan peran yang sesuai tidak ditemukan.");
        }
        throw error;
      }
      const profile = await tx.get(users.doc(account.uid));
      if (account.disabled || profile.get("role") !== role) {
        fail("not-found", "Akun dengan peran yang sesuai tidak ditemukan.");
      }
      return profile;
    }
    const snap = await tx.get(
      users
        .where("nim", "==", value.toUpperCase())
        .where("role", "==", role)
        .limit(2),
    );
    if (snap.empty) {
      fail("not-found", "Akun dengan peran yang sesuai tidak ditemukan.");
    }
    if (snap.size !== 1) {
      fail(
        "failed-precondition",
        "Identitas belum unik. Gunakan email akun.",
      );
    }
    return snap.docs[0];
  }

  async function labRosterDocs(tx, labId, lab, field, userId, remove) {
    const [scheduled, groups] = await Promise.all([
      tx.get(
        sessions
          .where("labId", "==", labId)
          .where("status", "==", "scheduled")
          .limit(451),
      ),
      tx.get(classes.where("labId", "==", labId).limit(451)),
    ]);
    const related = [...scheduled.docs, ...groups.docs].filter((item) => {
      const data = item.data();
      const correctCourse =
        !text(data.courseCode) || matchingCourse(lab, data);
      return correctCourse && (!remove || values(data[field]).includes(userId));
    });
    if (scheduled.size > 450 || groups.size > 450) {
      fail(
        "resource-exhausted",
        "Terlalu banyak sesi atau kelas untuk satu perubahan.",
      );
    }
    return related;
  }

  async function resolveStudentByEmail(uid, data) {
    await requireRole(uid, ["assistant", "lab_assistant"], "Hanya asisten yang bisa mencari praktikan.");
    const typed = text(data?.email);
    const candidates = [...new Set([typed.toLowerCase(), typed])].filter(
      (email) => email.length > 0,
    );
    for (const email of candidates) {
      const snap = await users.where("email", "==", email).limit(1).get();
      if (snap.empty) continue;
      const student = snap.docs[0];
      const profile = student.data();
      if (profile.role !== "student") break;
      // Hanya field minimum: rules sengaja melarang query users oleh klien.
      return {
        uid: student.id,
        displayName: profile.displayName || "",
        nim: profile.nim || null,
      };
    }
    fail("not-found", "Praktikan dengan email itu tidak ditemukan.");
  }

  async function getLabSessionRoster(uid, data) {
    const labId = docId(data?.labId);
    const classId = docId(data?.classId);
    const [actor, group, lab] = await db.getAll(
      users.doc(uid),
      classes.doc(classId),
      labs.doc(labId),
    );
    if (
      !["assistant", "lab_assistant"].includes(actor.get("role")) ||
      !values(group.get("assistantIds")).includes(uid)
    ) {
      fail("permission-denied", "Anda tidak ditugaskan pada kelas ini.");
    }
    if (!lab.exists || lab.get("isActive") !== true) {
      fail("failed-precondition", "Pilih laboratorium yang aktif.");
    }
    if (!matchingCourse(lab.data(), group.data())) {
      fail(
        "failed-precondition",
        "Laboratorium berasal dari mata kuliah lain.",
      );
    }
    const courseId = text(lab.get("courseId"));
    const related = courseId
      ? (await assignments.where("courseId", "==", courseId).get()).docs
      : [];
    return {
      ...sessionRoster(
        group.data(),
        labId,
        related.map((item) => item.data()),
      ),
      toleranceMinutes: toleranceForLab(lab.data()),
      courseCode: text(group.get("courseCode")),
    };
  }

  async function issueAttendanceQr(uid, data) {
    await requireRole(
      uid,
      ["assistant", "lab_assistant"],
      "Hanya asisten sesi yang bisa menampilkan kode presensi.",
    );
    const sessionId = text(data?.sessionId);
    if (!SESSION_ID_PATTERN.test(sessionId)) {
      fail("invalid-argument", "sessionId tidak valid.");
    }
    const snap = await sessions.doc(sessionId).get();
    if (!snap.exists) fail("not-found", "Sesi tidak ditemukan.");
    const session = snap.data();
    if (!values(session.assistantIds).includes(uid)) {
      fail("permission-denied", "Kamu bukan asisten pada sesi ini.");
    }
    if (session.status !== "open") {
      fail("failed-precondition", "Sesi tidak sedang dibuka.", "invalid_status");
    }
    if (!withinCheckInWindow(session)) {
      fail(
        "failed-precondition",
        "Kode QR hanya tersedia dalam jendela presensi.",
        "outside_window",
      );
    }
    const issued = issueQrToken(sessionId, qrSecret);
    if (!issued) fail("invalid-argument", "sessionId tidak valid.");
    return issued;
  }

  async function submitQrCheckIn(uid, data) {
    const signedSessionId = verifyQrToken(text(data?.token), qrSecret);
    if (!signedSessionId) qrFailure("invalid_qr");
    const requestedSessionId = text(data?.sessionId);
    if (requestedSessionId && requestedSessionId !== signedSessionId) {
      qrFailure("invalid_qr");
    }

    const sessionSnap = await sessions.doc(signedSessionId).get();
    if (!sessionSnap.exists) qrFailure("session_not_found");
    const session = sessionSnap.data();

    const profileSnap = await users.doc(uid).get();
    if (!profileSnap.exists || profileSnap.get("role") !== "student") {
      fail("permission-denied", "Hanya praktikan yang bisa melakukan presensi.");
    }
    const leaveSnap = await leaveRequests.doc(`${signedSessionId}_${uid}`).get();
    if (isLeaveBlockingCheckIn(leaveSnap.exists ? leaveSnap.data() : null)) {
      qrFailure("leave_approved");
    }

    let lab = null;
    if (text(session.labId)) {
      const labSnap = await labs.doc(session.labId).get();
      if (labSnap.exists) lab = { id: labSnap.id, ...labSnap.data() };
    }
    const location = {
      latitude: finiteOrNull(data?.location?.latitude),
      longitude: finiteOrNull(data?.location?.longitude),
      accuracyMeters: finiteOrNull(data?.location?.accuracyMeters),
    };
    const validation = validateQrCheckIn({
      session,
      lab,
      location,
      studentId: uid,
    });
    if (!validation.ok) qrFailure(validation.reason);

    const attendanceId = `${signedSessionId}_${uid}`;
    const profile = profileSnap.data();
    const checkInMs = Date.now();
    const checkedInAt = new Date(checkInMs).toISOString();
    const toleranceMinutes = toleranceForLab({
      lateToleranceMinutes: session.toleranceMinutes,
    });
    const deadline =
      (session.startsAtMs ?? Date.parse(session.startsAt)) +
      toleranceMinutes * 60_000;
    const isLate = Number.isFinite(deadline) && checkInMs > deadline;
    const payload = {
      id: attendanceId,
      sessionId: signedSessionId,
      classId: session.classId ?? "",
      studentId: uid,
      studentName: profile.displayName || "",
      ...(profile.nim ? { studentNim: profile.nim } : {}),
      checkedInAt,
      punctuality: isLate ? "late" : "ontime",
      minutesLate: isLate ? Math.ceil((checkInMs - deadline) / 60_000) : 0,
      deviceLocation: {
        latitude: location.latitude,
        longitude: location.longitude,
        accuracyMeters: location.accuracyMeters,
      },
      distanceMeters: validation.distanceMeters,
    };

    try {
      await attendance.doc(attendanceId).create(payload);
    } catch (error) {
      if (error?.code === 6) {
        fail(
          "already-exists",
          "Kamu sudah presensi di sesi ini.",
          "already_checked_in",
        );
      }
      throw error;
    }
    return {
      attendanceId,
      checkedInAt,
      distanceMeters: validation.distanceMeters,
    };
  }

  async function importLab(uid, data) {
    const courseId = text(data?.courseId);
    const input = data?.input ?? {};
    const name = text(input.name);
    const building = text(input.building);
    const description = text(input.description);
    const { latitude, longitude, radiusMeters, isActive } = input;
    if (
      !name ||
      name.length > 160 ||
      !building ||
      building.length > 160 ||
      description.length > 1000 ||
      !Number.isFinite(latitude) ||
      Math.abs(latitude) > 90 ||
      !Number.isFinite(longitude) ||
      Math.abs(longitude) > 180 ||
      !Number.isInteger(radiusMeters) ||
      radiusMeters < 10 ||
      radiusMeters > 500 ||
      typeof isActive !== "boolean"
    ) {
      fail(
        "invalid-argument",
        "Data lab, koordinat, atau radius presensi tidak valid.",
      );
    }

    return db.runTransaction(async (tx) => {
      requireCourse((await tx.get(users.doc(uid))).data(), courseId);
      const known = await tx.get(
        labs.where("courseId", "==", courseId).where("name", "==", name),
      );
      const sameBuilding = known.docs.filter(
        (item) =>
          text(item.get("building")).toLowerCase() === building.toLowerCase(),
      );
      if (sameBuilding.length > 1) {
        fail(
          "failed-precondition",
          "Ada beberapa lab dengan nama dan gedung yang sama.",
        );
      }
      const ref =
        sameBuilding[0]?.ref ??
        labs.doc(
          "import_" +
            digest(courseId, name.toLowerCase(), building.toLowerCase()),
        );
      const existing = (await tx.get(ref)).data();
      if (existing && existing.courseId !== courseId) {
        fail(
          "permission-denied",
          "Lab berada di luar mata kuliah yang ditugaskan.",
        );
      }
      const now = new Date().toISOString();
      const payload = {
        courseId,
        name,
        building,
        description: description || null,
        location: { latitude, longitude },
        radiusMeters,
        isActive,
        updatedAt: now,
      };
      if (existing) tx.update(ref, payload);
      else
        tx.create(ref, {
          ...payload,
          courseCode: courseId,
          createdBy: uid,
          createdAt: now,
        });
      return { labId: ref.id };
    });
  }

  async function changeLabAssignment(uid, data) {
    const { action, identifier } = data ?? {};
    if (!["participant", "assistant", "move"].includes(action)) {
      fail("invalid-argument", "Jenis penempatan tidak valid.");
    }
    const labId = docId(data?.labId);
    const sourceId = action === "move" ? docId(data?.fromLabId) : null;
    if (sourceId === labId) {
      fail("invalid-argument", "Pilih lab tujuan yang berbeda.");
    }
    const kind = action === "assistant" ? "assistant" : "participant";
    const role = kind === "assistant" ? "assistant" : "student";

    return db.runTransaction(async (tx) => {
      const actor = (await tx.get(users.doc(uid))).data();
      const { lab } = await readLab(tx, actor, labId);
      const source = sourceId ? await readLab(tx, actor, sourceId, false) : null;
      if (source && source.lab.courseId !== lab.courseId) {
        fail(
          "failed-precondition",
          "Pemindahan hanya berlaku dalam mata kuliah yang sama.",
        );
      }
      const user = await resolveUser(tx, identifier, role);
      const ref = assignments.doc(
        digest(kind, kind === "assistant" ? labId : lab.courseId, user.id),
      );
      const previous = (await tx.get(ref)).data();
      const field = kind === "assistant" ? "assistantIds" : "participantIds";
      if (source && previous?.labId !== sourceId) {
        fail("failed-precondition", "Praktikan tidak terdaftar pada lab asal.");
      }
      if (!source && previous && previous.labId !== labId) {
        fail(
          "failed-precondition",
          "Praktikan sudah ditempatkan. Gunakan fitur pemindahan lab.",
        );
      }
      const [targetDocs, sourceDocs] = await Promise.all([
        labRosterDocs(tx, labId, lab, field, user.id, false),
        source
          ? labRosterDocs(tx, sourceId, source.lab, field, user.id, true)
          : [],
      ]);
      if (targetDocs.length + sourceDocs.length > 450) {
        fail(
          "resource-exhausted",
          "Terlalu banyak roster untuk satu perubahan.",
        );
      }

      tx.set(ref, {
        courseId: lab.courseId,
        labId,
        userId: user.id,
        assignmentType: kind,
        updatedBy: uid,
        updatedAt: FieldValue.serverTimestamp(),
      });
      for (const item of targetDocs) {
        tx.update(item.ref, { [field]: FieldValue.arrayUnion(user.id) });
      }
      for (const item of sourceDocs) {
        tx.update(item.ref, { [field]: FieldValue.arrayRemove(user.id) });
      }
      return { uid: user.id, labId };
    });
  }

  async function deleteLabSafely(uid, data) {
    const labId = docId(data?.labId);
    return db.runTransaction(async (tx) => {
      const actor = (await tx.get(users.doc(uid))).data();
      const { ref, lab } = await readLab(tx, actor, labId, false);
      const checks = [
        sessions.where("labId", "==", labId).limit(1),
        classes.where("labId", "==", labId).limit(1),
        assignments.where("labId", "==", labId).limit(1),
      ];
      if (text(lab.name)) checks.push(sessions.where("lab", "==", lab.name));
      const results = await Promise.all(checks.map((query) => tx.get(query)));
      const exactReference = results.slice(0, 3).some((item) => !item.empty);
      const legacyReference = results[3]?.docs.some(
        (item) => !text(item.get("labId")),
      );
      if (exactReference || legacyReference) {
        fail(
          "failed-precondition",
          "Lab masih tercatat pada sesi, kelas, atau penempatan. Nonaktifkan untuk menjaga riwayat.",
          "lab_in_use",
        );
      }
      tx.delete(ref);
      return { ok: true };
    });
  }

  function requireMidtransKey() {
    if (!midtransKey) {
      fail(
        "internal",
        "Server pembayaran belum dikonfigurasi.",
        "server_not_configured",
      );
    }
  }

  async function fetchMidtransStatus(orderId) {
    const res = await fetch(
      MIDTRANS_STATUS_URL + "/" + encodeURIComponent(orderId) + "/status",
      {
        headers: {
          Accept: "application/json",
          Authorization: midtransAuth(midtransKey),
        },
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!res.ok) throw new Error("Midtrans status HTTP_" + res.status);
    return res.json();
  }

  async function createMidtransSnap(orderId, amount, fine, user) {
    const body = {
      transaction_details: {
        order_id: orderId,
        gross_amount: Math.round(amount),
      },
      item_details: [
        {
          id: fine.id,
          price: Math.round(amount),
          quantity: 1,
          name: ("Denda " + (fine.courseName || "Praktikum")).slice(0, 50),
        },
      ],
      customer_details: {
        first_name: (user.displayName || "Praktikan").slice(0, 50),
        email: user.email || undefined,
      },
      callbacks: { finish: "ppkmobile://payment-finish" },
    };
    const res = await fetch(MIDTRANS_SNAP_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: midtransAuth(midtransKey),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error_messages?.join(", ") || "Midtrans Snap gagal");
    }
    return data;
  }

  /**
   * Notifikasi pembayaran dikirim dari aksi server, bukan listener, karena
   * `payment_transactions` hanya ditulis worker ini. ID event deterministik
   * menjaga webhook yang diulang tidak membuat notifikasi ganda.
   */
  async function notifyPaymentChange(event) {
    if (!event) return;
    const notices = paymentEvents(event.before, event.after);
    if (!notices.length) return;
    try {
      await notify({
        eventId: `payment_transactions:${event.orderId}:${event.after.status}`,
        eventTime: event.eventTime,
        notices,
        source: event.source,
      });
    } catch (error) {
      console.error("[push] payment notification error", error);
    }
  }

  async function createFineCheckout(uid, data) {
    requireMidtransKey();
    const fineId = text(data?.fineId);
    if (!fineId) fail("invalid-argument", "fineId wajib.");
    const fineRef = fines.doc(fineId);

    const result = await db.runTransaction(async (tx) => {
      const fineSnap = await tx.get(fineRef);
      if (!fineSnap.exists) fail("not-found", "Tagihan tidak ditemukan.");
      const fine = { id: fineSnap.id, ...fineSnap.data() };
      if (fine.studentId !== uid) fail("permission-denied", "Bukan tagihan Anda.");
      if (fine.status === "paid") fail("failed-precondition", "Tagihan sudah dibayar.");
      if (fine.status === "waived") {
        fail("failed-precondition", "Tagihan sudah dibebaskan.");
      }

      if (fine.pendingOrderId) {
        const pendingSnap = await tx.get(transactions.doc(fine.pendingOrderId));
        if (pendingSnap.exists) {
          const pending = pendingSnap.data();
          if (pending.status === "pending" && pending.snapRedirectUrl) {
            return {
              orderId: pendingSnap.id,
              redirectUrl: pending.snapRedirectUrl,
              reused: true,
            };
          }
        }
      }

      const orderId =
        "fine_" +
        fineId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 60) +
        "_" +
        Date.now();
      const now = new Date().toISOString();
      tx.set(transactions.doc(orderId), {
        fineId,
        studentId: uid,
        sessionId: fine.sessionId || null,
        amount: Math.round(fine.amount),
        status: "pending",
        createdAt: now,
        updatedAt: now,
        paidAt: null,
        snapRedirectUrl: null,
        midtransTransactionId: null,
        paymentType: null,
        failureReason: null,
      });
      tx.update(fineRef, { pendingOrderId: orderId, updatedAt: now });
      return { orderId, amount: Math.round(fine.amount), fine };
    });

    if (result.reused) {
      return { ok: true, orderId: result.orderId, redirectUrl: result.redirectUrl };
    }

    try {
      const userSnap = await users.doc(uid).get();
      const snap = await createMidtransSnap(
        result.orderId,
        result.amount,
        result.fine,
        userSnap.exists ? userSnap.data() : {},
      );
      const redirectUrl = snap.redirect_url || snap.redirectUrl;
      await transactions.doc(result.orderId).update({
        snapRedirectUrl: redirectUrl || null,
        updatedAt: new Date().toISOString(),
      });
      if (!redirectUrl) throw new Error("Redirect URL kosong");
      return { ok: true, orderId: result.orderId, redirectUrl };
    } catch (error) {
      console.error("[midtrans] snap error", error.message);
      const failedAt = new Date().toISOString();
      const failureReason = String(error.message || "snap_error").slice(0, 200);
      await transactions.doc(result.orderId).update({
        status: "failed",
        failureReason,
        updatedAt: failedAt,
      });
      await fines.doc(fineId).update({
        pendingOrderId: FieldValue.delete(),
        updatedAt: failedAt,
      });
      await notifyPaymentChange({
        orderId: result.orderId,
        before: { status: "pending" },
        after: {
          ...result.fine,
          fineId,
          studentId: uid,
          status: "failed",
          failureReason,
          updatedAt: failedAt,
        },
        source: { ...result.fine, fineId, studentId: uid, status: "failed" },
        eventTime: failedAt,
      });
      fail("internal", "Gagal membuat transaksi pembayaran.", "payment_failed");
    }
  }

  async function midtransWebhook(data) {
    requireMidtransKey();
    const orderId = String(data?.order_id || "");
    const statusCode = String(data?.status_code || "");
    const grossAmount = String(data?.gross_amount || "");
    const signature = String(data?.signature_key || "");
    if (!orderId || !statusCode || !grossAmount || !signature) {
      return { status: 400, body: { ok: false, reason: "invalid_argument" } };
    }
    const expected = midtransSignature(
      orderId,
      statusCode,
      grossAmount,
      midtransKey,
    );
    if (signature !== expected) {
      console.warn("[midtrans] signature tidak sah", orderId);
      return { status: 403, body: { ok: false, reason: "invalid_signature" } };
    }

    const official = await fetchMidtransStatus(orderId);
    const status = mapMidtransStatus(official);
    const paidAt =
      official.settlement_time ||
      official.transaction_time ||
      new Date().toISOString();
    const txRef = transactions.doc(orderId);
    const notification = await db.runTransaction(async (tx) => {
      const txSnap = await tx.get(txRef);
      if (!txSnap.exists) return null;
      const current = txSnap.data();
      if (current.status === "success") return null;
      if (current.status === "failed" && status === "pending") return null;

      const amount = Math.round(Number(official.gross_amount || current.amount));
      if (amount !== Math.round(Number(current.amount))) {
        console.warn("[midtrans] jumlah tidak cocok", orderId);
        return null;
      }

      // Transaksi Firestore menolak read setelah write: baca denda dulu.
      const fineRef = fines.doc(current.fineId);
      const fineSnap = await tx.get(fineRef);
      const fine = fineSnap.exists ? fineSnap.data() : null;

      const now = new Date().toISOString();
      const update = {
        status,
        updatedAt: now,
        midtransTransactionId:
          official.transaction_id || current.midtransTransactionId || null,
        paymentType: official.payment_type || current.paymentType || null,
      };
      if (status === "success") update.paidAt = paidAt;
      if (status === "failed") {
        update.failureReason = String(official.transaction_status || "failed");
      }
      tx.update(txRef, update);
      if (fine && fine.studentId === current.studentId) {
        if (
          status === "success" &&
          fine.status !== "paid" &&
          fine.status !== "waived"
        ) {
          tx.update(fineRef, {
            status: "paid",
            paidAt,
            pendingOrderId: FieldValue.delete(),
            updatedAt: now,
          });
        } else if (
          status === "failed" &&
          fine.pendingOrderId === orderId &&
          fine.status === "unpaid"
        ) {
          tx.update(fineRef, {
            pendingOrderId: FieldValue.delete(),
            updatedAt: now,
          });
        }
      }

      return {
        orderId,
        before: current,
        after: { ...current, ...update },
        source: { ...(fine ?? {}), ...current, ...update },
        eventTime: now,
      };
    });
    await notifyPaymentChange(notification);
    return { status: 200, body: { ok: true } };
  }

  /**
   * Rekap presensi untuk seluruh mata kuliah yang dikelola Aslab. Dokumen
   * attendance tidak bisa dibaca klien karena aturan Firestore membatasi
   * aksesnya ke asprak penanggung jawab sesi (#85).
   */
  async function getAslabAttendanceAnalytics(uid, body) {
    const actor = await requireAslab(uid);
    const courseIds = [...new Set(values(body?.courseIds).map(text))].filter(
      Boolean,
    );
    const managed = values(actor.managedCourseIds);
    if (!courseIds.length || courseIds.some((id) => !managed.includes(id))) {
      fail("permission-denied", "Mata kuliah di luar cakupan Aslab.");
    }

    const fromIso = text(body?.fromIso);
    const toIso = text(body?.toIso);
    const from = Date.parse(fromIso);
    const to = Date.parse(toIso);
    const MAX_RANGE_MS = 40 * 24 * 60 * 60 * 1000;
    if (
      !Number.isFinite(from) ||
      !Number.isFinite(to) ||
      from >= to ||
      to - from > MAX_RANGE_MS
    ) {
      fail("invalid-argument", "Rentang periode tidak valid.");
    }

    const sessionSnapshots = await Promise.all(
      chunk(courseIds).map((valuesChunk) =>
        sessions
          .where("courseCode", "in", valuesChunk)
          .where("startsAt", ">=", fromIso)
          .where("startsAt", "<", toIso)
          .get(),
      ),
    );
    const sessionList = uniqueById(
      sessionSnapshots.flatMap((snap) => snap.docs.map(withId)),
    );
    const sessionIds = sessionList.map((item) => item.id);
    const [attendanceList, leaveList, labList, classList] = await Promise.all([
      readByField(attendance, "sessionId", sessionIds),
      readByField(leaveRequests, "sessionId", sessionIds),
      readByField(labs, "courseId", courseIds),
      readByField(classes, "courseCode", courseIds),
    ]);

    return buildAslabAnalytics({
      sessions: sessionList,
      attendance: attendanceList,
      leaves: leaveList,
      labs: labList,
      classes: classList,
      range: { start: fromIso, end: toIso },
    });
  }

  async function getAslabAttendanceRoster(uid, body) {
    const actor = await requireAslab(uid);
    const sessionId = docId(body?.sessionId);
    const snap = await sessions.doc(sessionId).get();
    if (!snap.exists) fail("not-found", "Sesi tidak ditemukan.");
    const sessionData = withId(snap);

    let courseCode = text(sessionData.courseCode);
    if (!courseCode && sessionData.classId) {
      const classSnap = await classes.doc(docId(sessionData.classId)).get();
      if (classSnap.exists) courseCode = text(classSnap.get("courseCode"));
    }
    if (!courseCode && sessionData.labId) {
      const labSnap = await labs.doc(docId(sessionData.labId)).get();
      if (labSnap.exists) courseCode = text(labSnap.get("courseId"));
    }
    requireCourse(actor, courseCode);

    const [attendanceSnap, leaveSnap] = await Promise.all([
      attendance.where("sessionId", "==", sessionId).get(),
      leaveRequests.where("sessionId", "==", sessionId).get(),
    ]);
    const recap = buildAslabRoster({
      session: sessionData,
      attendees: attendanceSnap.docs.map(withId),
      leaves: leaveSnap.docs.map(withId),
    });
    return {
      session: {
        id: sessionId,
        courseName: text(sessionData.courseName),
        groupName: text(sessionData.groupName),
        lab: text(sessionData.lab),
        startsAt: text(sessionData.startsAt),
        endsAt: text(sessionData.endsAt),
        status: text(sessionData.status),
      },
      ...recap,
    };
  }

  return {
    changeLabAssignment,
    createFineCheckout,
    deleteLabSafely,
    getAslabAttendanceAnalytics,
    getAslabAttendanceRoster,
    getLabSessionRoster,
    importLab,
    issueAttendanceQr,
    midtransWebhook,
    resolveStudentByEmail,
    submitQrCheckIn,
  };
}
