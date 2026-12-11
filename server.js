const express = require("express");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(__dirname));

// Simple in-memory store for prototype testing (swap with MongoDB/Postgres in production)
const state = {
  transactions: new Map(), // ref -> transaction record
  vaultKes: 45000,
  fiatKes: 12500,
  crewBonusCounter: 0,
};

// Health check
app.get("/api/health", (req, res) => {
  res.json({
    status: "LIPA Upay running 🚀",
    timestamp: new Date().toISOString(),
    pendingOrPaidCount: state.transactions.size,
  });
});

// Initiate a tap-to-pay / QR / STK checkout session
app.post("/api/checkout/initiate", (req, res) => {
  const {
    amount,
    currency = "KES",
    method = "NFC Tap",
    vehicleId = "KCA 101A",
    routeStage = "CBD → Ngong",
    wallet = "5442211",
    phone,
  } = req.body || {};

  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    return res.status(400).json({ error: "Valid positive amount is required" });
  }

  const ref = `LIPA-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
  const tx = {
    ref,
    amount: numericAmount,
    currency,
    method,
    vehicleId,
    routeStage,
    wallet,
    phone: phone || null,
    status: "PENDING",
    createdAt: new Date().toISOString(),
    settledAt: null,
  };

  state.transactions.set(ref, tx);

  // In production: request Daraja OAuth token & trigger STK Push / C2B register URLs here
  return res.status(201).json({
    ok: true,
    transaction: tx,
    mpesaPrompt: phone
      ? `STK Push queued for ${phone} (${numericAmount} ${currency}) to wallet ${wallet}`
      : `Awaiting tap / QR scan / wallet payment to ${wallet}`,
  });
});

// Confirm / settle a transaction (idempotent)
app.post("/api/checkout/confirm", (req, res) => {
  const { ref, localAmountKes } = req.body || {};
  if (!ref || !state.transactions.has(ref)) {
    return res.status(404).json({ error: "Transaction reference not found" });
  }

  const tx = state.transactions.get(ref);
  if (tx.status === "PAID") {
    return res.json({ ok: true, idempotent: true, transaction: tx, balances: getBalances() });
  }

  const settledKes = Number(localAmountKes) > 0 ? Number(localAmountKes) : tx.amount;
  tx.status = "PAID";
  tx.settledAt = new Date().toISOString();
  tx.settledKes = settledKes;

  state.fiatKes += settledKes;
  state.crewBonusCounter += 1;

  let bonusAwarded = 0;
  if (state.crewBonusCounter >= 10) {
    state.crewBonusCounter = 0;
    bonusAwarded = 50;
    state.fiatKes += bonusAwarded;
  }

  return res.json({
    ok: true,
    transaction: tx,
    bonusAwarded,
    crewBonusCounter: state.crewBonusCounter,
    balances: getBalances(),
  });
});

// Safaricom Daraja STK Push callback webhook endpoint
app.post("/api/mpesa/stk-callback", (req, res) => {
  const stkCallback = req.body?.Body?.stkCallback;
  if (!stkCallback) {
    return res.json({ ResultCode: 0, ResultDesc: "Callback received (no STK payload)" });
  }

  const { CheckoutRequestID, ResultCode, ResultDesc } = stkCallback;
  const existing = state.transactions.get(CheckoutRequestID) || {
    ref: CheckoutRequestID,
    createdAt: new Date().toISOString(),
  };

  if (ResultCode === 0) {
    const items = stkCallback.CallbackMetadata?.Item || [];
    const amountItem = items.find((i) => i.Name === "Amount");
    const receiptItem = items.find((i) => i.Name === "MpesaReceiptNumber");
    const phoneItem = items.find((i) => i.Name === "PhoneNumber");

    const settledKes = Number(amountItem?.Value || 0);
    if (existing.status !== "PAID") {
      existing.status = "PAID";
      existing.settledAt = new Date().toISOString();
      existing.settledKes = settledKes;
      existing.mpesaReceipt = receiptItem?.Value || null;
      existing.phone = phoneItem?.Value || existing.phone || null;
      if (settledKes > 0) state.fiatKes += settledKes;
      state.transactions.set(CheckoutRequestID, existing);
    }
  } else {
    existing.status = "FAILED";
    existing.resultDesc = ResultDesc;
    state.transactions.set(CheckoutRequestID, existing);
  }

  // Always acknowledge Safaricom callbacks quickly with 200 OK
  return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
});

// Safaricom Daraja C2B Validation & Confirmation endpoints
app.post("/api/mpesa/c2b/validation", (req, res) => {
  return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
});

app.post("/api/mpesa/c2b/confirmation", (req, res) => {
  const payload = req.body || {};
  const transId = payload.TransID || `C2B-${Date.now()}`;
  const amount = Number(payload.TransAmount || 0);

  if (!state.transactions.has(transId) && amount > 0) {
    state.transactions.set(transId, {
      ref: transId,
      amount,
      currency: "KES",
      method: "M-Pesa C2B",
      vehicleId: payload.BillRefNumber || "TILL/FLEET",
      status: "PAID",
      mpesaReceipt: transId,
      phone: payload.MSISDN || null,
      settledKes: amount,
      settledAt: new Date().toISOString(),
    });
    state.fiatKes += amount;
  }

  return res.json({ ResultCode: 0, ResultDesc: "Confirmation received" });
});

// Matatu SACCO / Owner / Crew split & vault settlement summary
app.get("/api/settlement/summary", (req, res) => {
  const vaultReserveRate = 0.15;
  const vaultAllocation = Number((state.fiatKes * vaultReserveRate).toFixed(2));
  const distributable = Number((state.fiatKes - vaultAllocation).toFixed(2));

  // Example configurable matatu split on distributable operating funds:
  // 70% Vehicle Owner, 15% SACCO Levy, 15% Crew (Driver/Conductor)
  const splits = {
    ownerShareKes: Number((distributable * 0.7).toFixed(2)),
    saccoLevyKes: Number((distributable * 0.15).toFixed(2)),
    crewShareKes: Number((distributable * 0.15).toFixed(2)),
  };

  return res.json({
    balances: getBalances(),
    vaultAllocationKes: vaultAllocation,
    splits,
    recentTransactions: Array.from(state.transactions.values()).slice(-20).reverse(),
  });
});

function getBalances() {
  return {
    fiatKes: Number(state.fiatKes.toFixed(2)),
    vaultKes: Number(state.vaultKes.toFixed(2)),
    crewBonusCounter: state.crewBonusCounter,
  };
}

// Fallback: always return index.html
app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.listen(PORT, () => {
  console.log(`✅ LIPA running on port ${PORT}`);
});