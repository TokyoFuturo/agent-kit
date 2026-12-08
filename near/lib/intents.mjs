// Moving money between NEAR and Robinhood Chain with NEAR Intents (1Click). The program that runs this calls the service ITSELF, under the service's terms:
// no Tokyo server stands in between, and Tokyo never holds the money. NEAR Intents has no testnet: every non-dry transfer is real money.
import { createHash, createPublicKey, verify as edVerify } from "node:crypto";
import { b58decode, b58encode, isAccountId } from "./near.mjs";
import { isAddress, getAddress, parseUnits } from "./evm.mjs";

export const ONECLICK = "https://1click.chaindefuser.com/v0";
export const TERMS = "https://docs.near-intents.org/security-compliance/terms-of-service";
export const SIGNER_KEY = "ed25519:reYaWhvwu8Jzo3WUM3zhn6VrhuMEF4eADL17qtRVifc";   // 1Click's quote signing key, from its published SDK 0.1.26 (checked 5 Dec 2026)
export const LIMITS = { perMoveUsd: 25, perDayUsd: 100, maxLossPercent: 10, slippageBps: 100, minutes: 60 };
const t = (symbol, decimals, assetId, contract = null) => ({ symbol, decimals, assetId, contract });
export const ASSETS = {
  near: { USDC: t("USDC", 6, "nep141:17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1", "17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1"), NEAR: t("NEAR", 24, "nep141:wrap.near", "wrap.near") },
  hood: { USDG: t("USDG", 6, "nep141:hood-0x5fc5360d0400a0fd4f2af552add042d716f1d168.omft.near", "0x5fc5360d0400a0fd4f2af552add042d716f1d168"), ETH: t("ETH", 18, "nep141:hood.omft.near") },
};
export const asset = (chain, symbol) => { const a = ASSETS[chain] && ASSETS[chain][String(symbol).toUpperCase()]; if (!a) throw new Error(`On ${chain} this kit moves ${Object.keys(ASSETS[chain] || {}).join(" or ")}.`); return a; };

export function toUnits(amount, decimals) {
  if (!/^\d{1,9}(\.\d+)?$/.test(String(amount))) throw new Error("The amount is a plain positive number, for example 5 or 0.5.");
  if ((String(amount).split(".")[1] || "").length > decimals) throw new Error(`At most ${decimals} decimals.`);
  const v = parseUnits(String(amount), decimals); if (v <= 0n) throw new Error("The amount must be above zero."); return v;
}

/** direction "in": NEAR -> the agent's Robinhood wallet. "out": that wallet -> the NEAR account. Refunds always go back to the sender. */
export function quoteBody({ direction, symbolIn, symbolOut, units, nearAccount, wallet, now, dry }, limits = LIMITS) {
  if (!isAccountId(nearAccount)) throw new Error("Bad NEAR account id.");
  if (!isAddress(wallet)) throw new Error("Bad wallet address.");
  const inbound = direction === "in"; if (!inbound && direction !== "out") throw new Error("direction is in or out");
  const from = asset(inbound ? "near" : "hood", symbolIn), to = asset(inbound ? "hood" : "near", symbolOut);
  return { dry, swapType: "EXACT_INPUT", slippageTolerance: limits.slippageBps, originAsset: from.assetId, depositType: "ORIGIN_CHAIN", destinationAsset: to.assetId, amount: units.toString(),
    refundTo: inbound ? nearAccount : getAddress(wallet), refundType: "ORIGIN_CHAIN", recipient: inbound ? getAddress(wallet) : nearAccount, recipientType: "DESTINATION_CHAIN",
    deadline: new Date((now + limits.minutes * 60) * 1000).toISOString() };
}

// ------------------------------------------------------------------ checking the reply
export function stableStringify(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(x => x === undefined ? "null" : stableStringify(x)).join(",") + "]";
  return "{" + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ":" + stableStringify(v[k])).join(",") + "}";
}
/** The same signed fields, in the same way, as verifyQuoteSignature in the 1Click SDK. */
export function signedHash(reply) {
  const r = reply.quoteRequest, q = reply.quote, pick = (o, keys) => Object.fromEntries(keys.map(k => [k, o[k]]));
  const req = pick(r, ["dry", "swapType", "slippageTolerance", "originAsset", "depositType", "destinationAsset", "amount", "refundTo", "refundType", "recipient", "recipientType", "deadline"]);
  for (const k of ["quoteWaitingTimeMs", "referral", "virtualChainRecipient", "virtualChainRefundRecipient", "customRecipientMsg"]) req[k] = r[k] || undefined;
  const quote = pick(q, ["amountIn", "amountInFormatted", "amountInUsd", "minAmountIn", "amountOut", "amountOutFormatted", "amountOutUsd", "minAmountOut"]);
  if (!r.dry) for (const k of ["depositAddress", "depositMemo", "deadline", "timeWhenInactive", "timeEstimate", "refundFee", "withdrawFee"]) quote[k] = q[k] || undefined;
  return b58encode(createHash("sha256").update(stableStringify({ ...req, ...quote, timestamp: reply.timestamp })).digest());
}
export function signatureValid(reply, signerKey = SIGNER_KEY) {
  try {
    const key = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), b58decode(signerKey.slice(8))]), format: "der", type: "spki" });
    return edVerify(null, Buffer.from(signedHash(reply)), key, b58decode(reply.signature.replace(/^ed25519:/, "")));
  } catch { return false; }
}
/** Everything that must hold before money is sent to a quote. Returns a list of problems; empty means safe. */
export function quoteProblems(reply, asked, { now, limits = LIMITS, signerKey = SIGNER_KEY } = {}) {
  const q = reply && reply.quote, echo = reply && reply.quoteRequest;
  if (!q || !echo) return [`No quote: ${String((reply && reply.message) || "unreadable reply").slice(0, 200)}`];
  const out = [];
  if (!signatureValid(reply, signerKey)) out.push("The reply is not signed by 1Click's known key.");
  for (const k of ["dry", "swapType", "slippageTolerance", "originAsset", "destinationAsset", "amount", "recipient", "refundTo", "depositType", "recipientType", "refundType", "deadline"]) if (String(echo[k]) !== String(asked[k])) out.push(`The reply changed ${k}.`);
  if (String(q.amountIn) !== String(asked.amount)) out.push("The amount to send differs from what was asked.");
  if (Array.isArray(echo.appFees) && echo.appFees.length) out.push("A fee was added that nobody asked for.");
  const inUsd = Number(q.amountInUsd), outUsd = Number(q.amountOutUsd);
  if (!(inUsd > 0) || !(outUsd > 0)) out.push("The reply gives no dollar value to check.");
  else {
    if (inUsd > limits.perMoveUsd) out.push(`About $${inUsd.toFixed(2)} is above the limit of $${limits.perMoveUsd} a move.`);
    if (outUsd < inUsd * (1 - limits.maxLossPercent / 100)) out.push(`You would receive about $${outUsd.toFixed(2)} for $${inUsd.toFixed(2)}: more than ${limits.maxLossPercent}% lost. Move a larger amount or try later.`);
  }
  let min = 0n, expected = 0n; try { min = BigInt(q.minAmountOut); expected = BigInt(q.amountOut); } catch { out.push("The reply gives no readable amounts."); }
  if (expected > 0n && min < expected * BigInt(10000 - limits.slippageBps - 5) / 10000n) out.push("The least you would receive is below the allowed slippage.");
  if (!asked.dry) {
    if (!q.depositAddress) out.push("No deposit address.");
    if (now !== undefined && !(Date.parse(q.deadline) / 1000 > now + 120)) out.push("The deposit window is closed or about to close.");
  }
  return out;
}

// ------------------------------------------------------------------ the service
export function oneClick({ fetchFn = (u, i) => fetch(u, i), apiKey, base = ONECLICK } = {}) {
  const headers = { "content-type": "application/json", ...(apiKey ? { "x-api-key": apiKey } : {}) };
  const json = async (url, init) => { const r = await fetchFn(url, { ...init, headers }); const text = await r.text(); let j; try { j = JSON.parse(text); } catch { throw new Error(`1Click answered ${r.status}: ${text.slice(0, 200)}`); } if (r.status >= 400) throw new Error(`1Click refused (${r.status}): ${String(j.message || text).slice(0, 300)}`); return j; };
  return {
    tokens: () => json(base + "/tokens", {}),
    quote: body => json(base + "/quote", { method: "POST", body: JSON.stringify(body) }),
    submitDeposit: body => json(base + "/deposit/submit", { method: "POST", body: JSON.stringify(body) }),
    status: (depositAddress, depositMemo) => json(`${base}/status?depositAddress=${encodeURIComponent(depositAddress)}${depositMemo ? "&depositMemo=" + encodeURIComponent(depositMemo) : ""}`, {}),
  };
}
export const FINAL = new Set(["SUCCESS", "REFUNDED", "FAILED"]);

// ------------------------------------------------------------------ the NEAR deposit
const GAS = 30n * 10n ** 12n;
/** The function calls that send a quote's deposit from NEAR. Plain NEAR is wrapped in the same transaction. */
export async function nearDepositActions(near, { symbol, accountId, quote }) {
  const a = asset("near", symbol), dep = quote.depositAddress, units = BigInt(quote.amountIn);
  if (!isAccountId(dep)) throw new Error("The deposit address is not a NEAR account.");
  if (dep === accountId) throw new Error("The deposit address is your own account.");
  const actions = [];
  const registration = async id => { if ((await near.view(a.contract, "storage_balance_of", { account_id: id })) !== null) return null; return BigInt((await near.view(a.contract, "storage_balance_bounds", {})).min); };
  if (a.symbol === "NEAR") {
    const own = await registration(accountId);
    if (own !== null) actions.push({ method: "storage_deposit", args: { account_id: accountId, registration_only: true }, gas: GAS, deposit: own });
    actions.push({ method: "near_deposit", args: {}, gas: GAS, deposit: units });
  }
  const need = await registration(dep);
  if (need !== null) { if (need > 10n ** 22n * 2n) throw new Error("The token asks an unusual registration fee."); actions.push({ method: "storage_deposit", args: { account_id: dep, registration_only: true }, gas: GAS, deposit: need }); }
  actions.push({ method: "ft_transfer", args: { receiver_id: dep, amount: units.toString(), ...(quote.depositMemo ? { memo: quote.depositMemo } : {}) }, gas: GAS, deposit: 1n });
  return { contract: a.contract, actions };
}
/** Can this NEAR account receive the token? Money sent to an account that cannot is refunded at best. */
export async function nearCanReceive(near, symbol, accountId) {
  const a = asset("near", symbol);
  return (await near.view(a.contract, "storage_balance_of", { account_id: accountId })) !== null;
}

// ------------------------------------------------------------------ the day's total
export function spentToday(moves, now) { return moves.filter(m => now - m.at < 86400).reduce((n, m) => n + m.usd, 0); }
export const overDay = (moves, usd, now, limits = LIMITS) => spentToday(moves, now) + usd > limits.perDayUsd;
