// NEAR side of the kit: read the chain, build and sign NEAR transactions, and ask NEAR's chain-signature contract to sign for another chain.
// No dependency: Node's own ed25519 and sha256, and a small borsh writer for the one transaction shape used here (function calls).
// The NEAR key stays in the process that runs this. It is never printed, logged or sent anywhere.
import { createHash, createPrivateKey, createPublicKey, sign as edSign } from "node:crypto";

export const NETWORKS = {
  mainnet: { signer: "v1.signer", rpc: ["https://rpc.mainnet.fastnear.com", "https://free.rpc.fastnear.com", "https://rpc.mainnet.near.org"] },
  testnet: { signer: "v1.signer-prod.testnet", rpc: ["https://rpc.testnet.fastnear.com", "https://rpc.testnet.near.org"] },
};
export const SIGN_GAS = 30n * 10n ** 12n;      // the contract needs at least 10 Tgas attached; the unused part comes back
export const SIGN_DEPOSIT = 1n;                // 1 yoctoNEAR, required by the signer contract
export const ECDSA_DOMAIN = 0;                 // secp256k1

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function b58decode(s) {
  if (typeof s !== "string" || !s.length || s.length > 200) throw new Error("bad base58");
  let n = 0n;
  for (const c of s) { const i = B58.indexOf(c); if (i < 0) throw new Error("bad base58"); n = n * 58n + BigInt(i); }
  const out = [];
  while (n > 0n) { out.unshift(Number(n & 255n)); n >>= 8n; }
  for (const c of s) { if (c !== "1") break; out.unshift(0); }
  return Buffer.from(out);
}
export function b58encode(bytes) {
  let n = 0n; for (const b of bytes) n = (n << 8n) | BigInt(b);
  let s = ""; while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; s = "1" + s; }
  return s;
}

const ACCOUNT = /^(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/;
export const isAccountId = s => typeof s === "string" && s.length >= 2 && s.length <= 64 && ACCOUNT.test(s);

// ------------------------------------------------------------------ keys
const PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI = Buffer.from("302a300506032b6570032100", "hex");
/** A near-cli style key: { account_id, private_key: "ed25519:<base58 of 64 bytes (seed + public), or of the 32 byte seed>" }. */
export function readKey(json) {
  const id = json && json.account_id, text = json && (json.private_key || json.secret_key);
  if (!isAccountId(id) || typeof text !== "string" || !text.startsWith("ed25519:")) throw new Error("The key file needs account_id and private_key (ed25519:...).");
  const raw = b58decode(text.slice(8));
  if (raw.length !== 64 && raw.length !== 32) throw new Error("That private key has the wrong length.");
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8, raw.subarray(0, 32)]), format: "der", type: "pkcs8" });
  const publicKey = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(SPKI.length);
  if (raw.length === 64 && !raw.subarray(32).equals(publicKey)) throw new Error("The key file is damaged: its two halves do not match.");
  return { accountId: id, publicKey, sign: data => edSign(null, data, privateKey) };
}

// ------------------------------------------------------------------ borsh and transactions
const u8 = n => Buffer.from([n]);
const le = (n, bytes) => { let v = BigInt(n); if (v < 0n) throw new Error("negative number"); const b = Buffer.alloc(bytes); for (let i = 0; i < bytes; i++) { b[i] = Number(v & 255n); v >>= 8n; } if (v !== 0n) throw new Error("number too large"); return b; };
const vec = b => Buffer.concat([le(b.length, 4), b]);
const str = s => vec(Buffer.from(s, "utf8"));
/** actions: [{ method, args: object, gas: bigint, deposit: bigint }], all on one contract. */
export function serializeTransaction({ signerId, publicKey, nonce, receiverId, blockHash, actions }) {
  if (blockHash.length !== 32 || publicKey.length !== 32) throw new Error("bad block hash or public key");
  return Buffer.concat([str(signerId), u8(0), publicKey, le(nonce, 8), str(receiverId), blockHash, le(actions.length, 4),
    ...actions.map(a => Buffer.concat([u8(2), str(a.method), vec(Buffer.from(JSON.stringify(a.args), "utf8")), le(a.gas, 8), le(a.deposit, 16)]))]);
}
export function signTransaction(key, tx) {
  const body = serializeTransaction({ ...tx, signerId: key.accountId, publicKey: key.publicKey });
  const hash = createHash("sha256").update(body).digest();
  return { bytes: Buffer.concat([body, u8(0), key.sign(hash)]), hash: b58encode(hash) };
}

// ------------------------------------------------------------------ RPC
export function nearClient(network = "mainnet", { fetchFn = (u, i) => fetch(u, i), rpc } = {}) {
  const net = NETWORKS[network]; if (!net) throw new Error("network is mainnet or testnet");
  const urls = rpc ? [rpc] : net.rpc;
  async function call(method, params, { retry = true } = {}) {
    let last = "no answer";
    for (const url of retry ? urls : urls.slice(0, 1)) {
      try {
        const j = await (await fetchFn(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
        if (j.result !== undefined && !j.error) return j.result;
        last = JSON.stringify(j.error || j).slice(0, 400);
      } catch (e) { last = String(e && e.message || e); }
    }
    throw new Error(`NEAR ${method} failed: ${last}`);
  }
  const view = async (contract, method, args) => {
    const r = await call("query", { request_type: "call_function", finality: "final", account_id: contract, method_name: method, args_base64: Buffer.from(JSON.stringify(args)).toString("base64") });
    if (!r.result) throw new Error(`NEAR view ${contract}.${method} failed: ${String(r.error || "").slice(0, 300)}`);
    return JSON.parse(Buffer.from(r.result).toString("utf8"));
  };
  /** The 64 byte secp256k1 public key the signer contract derives for (account, path). A read: no key needed. */
  const derivedPublicKey = async (accountId, path) => {
    if (!isAccountId(accountId)) throw new Error("That is not a NEAR account id.");
    const text = await view(net.signer, "derived_public_key", { path, predecessor: accountId, domain_id: ECDSA_DOMAIN });
    const raw = typeof text === "string" && text.startsWith("secp256k1:") ? b58decode(text.slice(10)) : null;
    if (!raw || raw.length !== 64) throw new Error("The signer contract returned an unexpected key.");
    return raw;
  };
  const account = async id => call("query", { request_type: "view_account", finality: "final", account_id: id });
  /** Signs and submits one transaction of function calls, once. Returns { hash, value } where value is the last call's return value. */
  async function send(key, receiverId, actions, { onHash } = {}) {
    const pk = "ed25519:" + b58encode(key.publicKey);
    const k = await call("query", { request_type: "view_access_key", finality: "final", account_id: key.accountId, public_key: pk });
    if (k.permission !== "FullAccess") throw new Error("A full access key of the account is needed (limited keys cannot attach a deposit).");
    const signed = signTransaction(key, { nonce: BigInt(k.nonce) + 1n, receiverId, blockHash: b58decode(k.block_hash), actions });
    if (onHash) onHash(signed.hash);
    let r;
    try { r = await call("send_tx", { signed_tx_base64: signed.bytes.toString("base64"), wait_until: "EXECUTED_OPTIMISTIC" }, { retry: false }); }
    catch (e) {
      // The answer may be lost although the transaction went out: ask for its result, never send a second one.
      for (let i = 0; i < 20 && !r; i++) { await new Promise(f => setTimeout(f, 3000)); try { r = await call("tx", { tx_hash: signed.hash, sender_account_id: key.accountId, wait_until: "EXECUTED_OPTIMISTIC" }); } catch { /* not seen yet */ } }
      if (!r) throw new Error(`${e.message}\nTransaction ${signed.hash} may or may not have gone through. Check it on a NEAR explorer before trying again.`);
    }
    const status = r.status || {};
    const bad = [r.transaction_outcome, ...(r.receipts_outcome || [])].find(o => o && o.outcome && o.outcome.status && o.outcome.status.Failure);
    if (status.SuccessValue === undefined || bad) throw new Error(`NEAR transaction ${signed.hash} failed: ${JSON.stringify(status.Failure || (bad && bad.outcome.status.Failure) || status).slice(0, 400)}`);
    return { hash: signed.hash, value: Buffer.from(status.SuccessValue, "base64").toString("utf8") };
  }
  /** Asks the signer contract to sign a 32 byte hash with the key derived for (this account, path). Costs NEAR gas. */
  async function requestSignature(key, path, hashHex, opts) {
    if (!/^[0-9a-f]{64}$/.test(hashHex)) throw new Error("The payload must be a 32 byte hash.");
    const r = await send(key, net.signer, [{ method: "sign", args: { request: { payload_v2: { Ecdsa: hashHex }, path, domain_id: ECDSA_DOMAIN } }, gas: SIGN_GAS, deposit: SIGN_DEPOSIT }], opts);
    const v = JSON.parse(r.value);
    const point = v && v.big_r && v.big_r.affine_point, s = v && v.s && v.s.scalar;
    if (!/^0[23][0-9a-fA-F]{64}$/.test(point || "") || !/^[0-9a-fA-F]{64}$/.test(s || "") || ![0, 1].includes(v.recovery_id)) throw new Error("The signer contract returned an unexpected signature.");
    return { r: "0x" + point.slice(2), s: "0x" + s, yParity: v.recovery_id, nearTx: r.hash };
  }
  return { network, signer: net.signer, call, view, account, derivedPublicKey, send, requestSignature };
}
