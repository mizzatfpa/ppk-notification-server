// Aturan registrasi, penempatan, dan undangan (proses bisnis asumsi 5, 6, 11–13).
// Murni agar bisa diuji tanpa Firestore.

const EMAIL_PATTERN = /^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/;
const NIM_PATTERN = /^[A-Z0-9]{6,20}$/;
const STUDENT_CLASS_PATTERN = /^[A-Z0-9]{1,10}$/;
const MIN_COHORT = 2000;
const MAX_COHORT = 2100;
/** Batas satu permintaan bulk agar muat dalam satu batch Firestore. */
export const MAX_BULK_ITEMS = 100;

/** Email atau NIM yang dinormalisasi, atau null bila bentuknya tidak dikenal. */
export function identifierOf(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (raw.includes("@")) {
    const email = raw.toLowerCase();
    return EMAIL_PATTERN.test(email) ? { kind: "email", value: email } : null;
  }
  const nim = raw.toUpperCase();
  return NIM_PATTERN.test(nim) ? { kind: "nim", value: nim } : null;
}

/** Identitas unik yang valid dan teks yang ditolak, dari input bulk. */
export function splitIdentifiers(values, accept = () => true) {
  const valid = new Map();
  const invalid = [];
  for (const value of Array.isArray(values) ? values : []) {
    const id = identifierOf(value);
    if (id && accept(id)) valid.set(id.value, id);
    else if (typeof value === "string" && value.trim())
      invalid.push(value.trim());
  }
  return { valid: [...valid.values()], invalid };
}

/** Kelas kuliah (mis. "A", "TI2") dalam huruf besar, atau null. */
export function studentClassOf(value) {
  const text = typeof value === "string" ? value.trim().toUpperCase() : "";
  return STUDENT_CLASS_PATTERN.test(text) ? text : null;
}

export function cohortOf(value) {
  const year = Number(value);
  return Number.isInteger(year) && year >= MIN_COHORT && year <= MAX_COHORT
    ? year
    : null;
}

/** Satu penempatan menunggu per kelas per identitas. */
export const pendingPlacementId = (classId, identifier) =>
  `${classId}__${identifier}`;
