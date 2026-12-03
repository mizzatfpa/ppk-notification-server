import assert from "node:assert/strict";
import test from "node:test";

import { mapMidtransStatus, midtransSignature } from "../src/paymentRules.js";

test("status Midtrans dipetakan monotonic", () => {
  assert.equal(mapMidtransStatus({ transaction_status: "settlement" }), "success");
  assert.equal(mapMidtransStatus({ transaction_status: "capture", fraud_status: "accept" }), "success");
  assert.equal(mapMidtransStatus({ transaction_status: "capture", fraud_status: "challenge" }), "pending");
  assert.equal(mapMidtransStatus({ transaction_status: "expire" }), "failed");
  assert.equal(
    midtransSignature("fine_1", "200", "10000", "key"),
    midtransSignature("fine_1", "200", "10000", "key"),
  );
});
