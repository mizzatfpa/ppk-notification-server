import { Buffer } from "node:buffer";
import { createHash, timingSafeEqual } from "node:crypto";

function midtransAuth(serverKey) {
  return "Basic " + Buffer.from(serverKey + ":").toString("base64");
}

function midtransSignature(orderId, statusCode, grossAmount, serverKey) {
  return createHash("sha512")
    .update(String(orderId) + String(statusCode) + String(grossAmount) + String(serverKey))
    .digest("hex");
}

/** Signature webhook = SHA-512(order_id + status_code + gross_amount + ServerKey). */
function midtransSignatureMatches(payload, serverKey) {
  const orderId = String(payload?.order_id || "");
  const statusCode = String(payload?.status_code || "");
  const grossAmount = String(payload?.gross_amount || "");
  const received = Buffer.from(String(payload?.signature_key || ""), "utf8");
  if (!orderId || !statusCode || !grossAmount || !received.length) return false;
  const expected = Buffer.from(
    midtransSignature(orderId, statusCode, grossAmount, serverKey),
    "utf8",
  );
  return received.length === expected.length && timingSafeEqual(received, expected);
}

function mapMidtransStatus(payload) {
  const tx = String(payload.transaction_status || "");
  const fraud = String(payload.fraud_status || "");
  if (tx === "capture") return fraud === "accept" ? "success" : "pending";
  if (tx === "settlement") return "success";
  if (tx === "pending") return "pending";
  if (["deny", "cancel", "expire", "failure"].includes(tx)) return "failed";
  return "pending";
}

export {
  mapMidtransStatus,
  midtransAuth,
  midtransSignature,
  midtransSignatureMatches,
};
