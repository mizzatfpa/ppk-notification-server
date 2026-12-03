import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

function midtransAuth(serverKey) {
  return "Basic " + Buffer.from(serverKey + ":").toString("base64");
}

function midtransSignature(orderId, statusCode, grossAmount, serverKey) {
  return createHash("sha512")
    .update(String(orderId) + String(statusCode) + String(grossAmount) + String(serverKey))
    .digest("hex");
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

export { mapMidtransStatus, midtransAuth, midtransSignature };
