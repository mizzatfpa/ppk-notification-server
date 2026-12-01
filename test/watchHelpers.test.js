import assert from "node:assert/strict";
import { test } from "node:test";

import { eligibilityKey, isNewDocument } from "../src/watchHelpers.js";

const timestamp = (millis) => ({
  toMillis: () => millis,
  isEqual: (other) => millis === other?.toMillis?.(),
});

const change = (created, updated) => ({
  doc: { createTime: created, updateTime: updated },
});

test("isNewDocument hanya benar untuk dokumen yang baru dibuat", () => {
  const created = timestamp(1000);
  assert.equal(isNewDocument(change(created, timestamp(1000))), true);
  assert.equal(isNewDocument(change(created, timestamp(2000))), false);
});

test("isNewDocument menerima Timestamp dan Date", () => {
  const created = new Date("2026-12-01T00:00:00.000Z");
  const same = new Date(created.getTime());
  assert.equal(isNewDocument(change(created, same)), true);
  assert.equal(
    isNewDocument(change(created, new Date(created.getTime() + 1))),
    false,
  );
});

test("isNewDocument menganggap dokumen tanpa waktu sebagai baru", () => {
  assert.equal(isNewDocument(change(null, timestamp(1000))), true);
  assert.equal(isNewDocument(change(timestamp(1000), undefined)), true);
});

test("eligibilityKey memetakan job ke dokumen yang diperiksa", () => {
  assert.equal(eligibilityKey({ sessionId: "s1" }), "sessions/s1");
  assert.equal(eligibilityKey({ leaveId: "l1" }), "leave_requests/l1");
  assert.equal(eligibilityKey({ fineId: "f1" }), "fines/f1");
  assert.equal(eligibilityKey({}), null);
});
