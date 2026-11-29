import assert from "node:assert/strict";
import test from "node:test";

import { settleWrite } from "../src/writeSettlement.js";

test("settleWrite mengubah tulis sukses menjadi null", async () => {
  assert.equal(await settleWrite(Promise.resolve({ _writeTime: {} })), null);
});

test("settleWrite menelan ALREADY_EXISTS", async () => {
  const error = Object.assign(new Error("exists"), { code: 6 });
  assert.equal(await settleWrite(Promise.reject(error)), null);
});

test("settleWrite meneruskan error lain", async () => {
  const error = Object.assign(new Error("denied"), { code: 7 });
  assert.equal(await settleWrite(Promise.reject(error)), error);
});
