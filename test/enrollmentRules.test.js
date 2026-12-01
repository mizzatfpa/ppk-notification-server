import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cohortOf,
  identifierOf,
  pendingPlacementId,
  splitIdentifiers,
  studentClassOf,
} from "../src/enrollmentRules.js";

test("identifierOf: email huruf kecil, NIM huruf besar", () => {
  assert.deepEqual(identifierOf(" Ana@Kampus.ac.id "), {
    kind: "email",
    value: "ana@kampus.ac.id",
  });
  assert.deepEqual(identifierOf("h1d022001"), {
    kind: "nim",
    value: "H1D022001",
  });
  assert.equal(identifierOf("abc"), null);
  assert.equal(identifierOf("a/b@x.id"), null);
});

test("splitIdentifiers: unik, yang rusak dilaporkan, filter jenis", () => {
  const { valid, invalid } = splitIdentifiers([
    "a@x.id",
    "A@X.ID",
    "H1D022001",
    "??",
    " ",
  ]);
  assert.equal(valid.length, 2);
  assert.deepEqual(invalid, ["??"]);
  const emailsOnly = splitIdentifiers(
    ["a@x.id", "H1D022001"],
    (id) => id.kind === "email",
  );
  assert.deepEqual(emailsOnly.invalid, ["H1D022001"]);
});

test("kelas kuliah, angkatan, dan ID penempatan menunggu", () => {
  assert.equal(studentClassOf(" ti2 "), "TI2");
  assert.equal(studentClassOf("A B"), null);
  assert.equal(cohortOf("2023"), 2023);
  assert.equal(cohortOf(1999), null);
  assert.equal(pendingPlacementId("k1", "a@x.id"), "k1__a@x.id");
});
