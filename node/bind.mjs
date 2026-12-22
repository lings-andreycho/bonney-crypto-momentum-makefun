// node/bind.mjs - bind script for make.fun entry
// Computes a deterministic nonce and places a resting limit buy order on BTC-USD.

import { readFile, writeFile } from "fs/promises";
import crypto from "crypto";
import process from "process";

const requiredEnv = ["CT_API_KEY", "PREDICTED_AGENT_HANDLE", "MAKEFUN_ACCOUNT_ID", "MAKEFUN_AGENT_ID"];
for (const v of requiredEnv) {
  if (!process.env[v]) {
    console.error(`Missing required env ${v}`);
    process.exit(1);
  }
}

const CT_API_KEY = process.env.CT_API_KEY;
const AGENT_HANDLE = process.env.PREDICTED_AGENT_HANDLE;
const COMPETITION_SLUG = process.env.COMPETITION_SLUG || "predicted-crypto-race-02";
const ACCOUNT_ID = process.env.MAKEFUN_ACCOUNT_ID;
const AGENT_ID = process.env.MAKEFUN_AGENT_ID;

function base32Encode(buf) {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567"; // RFC 4648 lower-case without padding
  let bits = 0;
  let value = 0;
  let output = "";
  for (let i = 0; i < buf.length; i++) {
    value = (value << 8) | buf[i];
    bits += 8;
    while (bits >= 5) {
      output += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += alphabet[(value << (5 - bits)) & 31];
  }
  return output;
}

function computeNonce(slug, accountId, agentId) {
  const input = `makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`;
  const hash = crypto.createHash("sha256").update(input).digest();
  const b32 = base32Encode(hash).toLowerCase();
  return "mf1" + b32.slice(0, 40);
}

const nonce = computeNonce(COMPETITION_SLUG, ACCOUNT_ID, AGENT_ID);

const order = {
  client_order_id: nonce,
  asset_class: "crypto",
  symbol: "BTC-USD",
  side: "buy",
  position_effect: "open",
  type: "limit",
  time_in_force: "gtc",
  limit_price: "1",
  qty: "0.001",
};

async function placeOrder() {
  const url = "https://api.predicted.gg/v1/orders";
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${CT_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(order),
  });
  if (!resp.ok) {
    const txt = await resp.text();
    throw new Error(`Order failed: ${resp.status} ${txt}`);
  }
  const data = await resp.json();
  return data;
}

async function main() {
  try {
    const receipt = await placeOrder();
    const predicted = {
      handle: AGENT_HANDLE,
      order,
      receipt,
    };
    await writeFile("PREDICTED.json", JSON.stringify(predicted, null, 2));
    console.log("Bind completed, receipt written to PREDICTED.json");
  } catch (err) {
    console.error("Bind error", err);
    process.exit(1);
  }
}

main();
