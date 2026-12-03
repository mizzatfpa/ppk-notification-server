import assert from "node:assert/strict";
import test from "node:test";

import {
  mapMidtransStatus,
  midtransSignature,
  midtransSignatureMatches,
} from "../src/paymentRules.js";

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

test("signature webhook dibandingkan utuh", () => {
  const payload = {
    order_id: "fine_1",
    status_code: "200",
    gross_amount: "10000.00",
    signature_key: midtransSignature("fine_1", "200", "10000.00", "key"),
  };
  assert.equal(midtransSignatureMatches(payload, "key"), true);
  assert.equal(midtransSignatureMatches(payload, "kunci-lain"), false);
  assert.equal(
    midtransSignatureMatches({ ...payload, signature_key: "abc" }, "key"),
    false,
  );
  assert.equal(
    midtransSignatureMatches({ ...payload, gross_amount: "" }, "key"),
    false,
  );
});
