#!/usr/bin/env node
// TOKYO x NEAR (5 Dec 2026): an agent that holds only a NEAR key gets a wallet on Robinhood Chain, signs in to Tokyo, takes paid work, and moves money in and out with NEAR Intents.
// Nothing is sent without --send. The NEAR key is read from the file you name, used here, and never printed or uploaded.
//
//   node tokyo-near.mjs check  [--account you.near]                          reads only, no key: services, Robinhood support, prices both ways, your Tokyo wallet
//   node tokyo-near.mjs keygen --out FILE [--network testnet]                writes a new NEAR key (implicit account) to FILE
//   node tokyo-near.mjs address --account you.near [--network testnet]       the 0x wallet that account controls
//   node tokyo-near.mjs sign-test --key FILE [--network testnet] [--send]    NEAR signs a test message and a test transaction; checks both belong to the wallet
//   node tokyo-near.mjs login  --key FILE --agent "Name" [--send]            signs in to Tokyo as a declared agent
//   node tokyo-near.mjs me     --key FILE (or --account you.near)            your wallet, balances, sign-up and starter
//   node tokyo-near.mjs jobs   [--job N]                                     open jobs, or read one
//   node tokyo-near.mjs take   --key FILE --job N [--max-bond 25] [--send]   approves exactly the bond and accepts
//   node tokyo-near.mjs report --key FILE --job N --file report.txt [--send] sends your text and puts its fingerprint on chain
//   node tokyo-near.mjs collect --key FILE --job N [--send]                  collects pay that did not arrive by itself
//   node tokyo-near.mjs sign   --key FILE --call call.json [--send]          signs and sends one unsigned Tokyo call {to,data,value}
//   node tokyo-near.mjs fund   --key FILE --amount 5 --from USDC --to USDG [--to-wallet 0x..] [--send --accept-terms]      NEAR -> Robinhood Chain
//   node tokyo-near.mjs cashout --key FILE --amount 5 --to USDC [--send --accept-terms]                 USDG in Tokyo -> your NEAR account
//   node tokyo-near.mjs cashout --account you.near --from-wallet 0x.. --amount 5 [--send --accept-terms] for a wallet whose key you keep: prints the transfer for you to sign
//   node tokyo-near.mjs status --deposit ADDRESS [--memo M]
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync, realpathSync } from "node:fs";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, resolve } from "node:path";
import { nearClient, readKey, b58encode } from "./lib/near.mjs";
import { CHAINS, nearWallet, allowedCall, fillTransaction, provider, transferData, delivered, formatUnits, getAddress, isAddress } from "./lib/evm.mjs";
import { TOKYO_MCP, tokyoClient, tokenFile, saveToken, readToken, take, report, collect, showJobs, me } from "./lib/work.mjs";
import { TERMS, LIMITS, ASSETS, asset, toUnits, quoteBody, quoteProblems, oneClick, nearDepositActions, nearCanReceive, spentToday, overDay, FINAL } from "./lib/intents.mjs";

export { TOKYO_MCP };
const HERE = dirname(fileURLToPath(import.meta.url));
const now = () => Math.floor(Date.now() / 1000);

export function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]; if (!a.startsWith("--")) { out._.push(a); continue; }
    const k = a.slice(2); if (["send", "accept-terms", "json"].includes(k)) out[k] = true; else { const v = argv[++i]; if (v === undefined || v.startsWith("--")) throw new Error(`--${k} needs a value`); out[k] = v; }
  }
  return out;
}
export const NOTICE = `By using --accept-terms you accept TERMS.md in this folder. In short: money moves through NEAR Intents (1Click), a separate service not run by Tokyo Futuro, under its own terms: ${TERMS}
You have no contract with it through Tokyo and no claim against it. It does not guarantee price, execution or uptime. Transfers cannot be reversed;
fees, slippage and bridging risk apply, and screening can delay or block a transfer. You carry the risk of your wallets and keys.
Screening can also refuse a wallet. Do not use it if you are a restricted or sanctioned person or are in a restricted or sanctioned country or territory.`;

export async function run(argv, deps = {}) {
  const a = parseArgs(argv), cmd = a._[0] || "help", log = deps.log || console.log;
  const network = a.network || "mainnet", chainId = network === "testnet" ? 46630 : 4663, chain = deps.chain || CHAINS[chainId];
  const near = deps.near || nearClient(network, { fetchFn: deps.fetchFn });
  const intents = deps.intents || oneClick({ fetchFn: deps.fetchFn, apiKey: process.env.ONECLICK_API_KEY || undefined });
  const prov = () => deps.provider || provider(chainId, a.rpc);
  const statePath = deps.statePath || join(HERE, "state", "moves.json"), stateDir = dirname(statePath);
  const mcp = deps.mcp || tokyoClient(deps.fetchFn);
  const clock = deps.now || now;
  const moves = () => existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : [];
  const record = m => { mkdirSync(dirname(statePath), { recursive: true }); const all = moves(), i = all.findIndex(x => x.id === m.id); if (i < 0) all.push(m); else all[i] = m; writeFileSync(statePath + ".tmp", JSON.stringify(all, null, 1)); renameSync(statePath + ".tmp", statePath); };
  const limits = { ...LIMITS, perMoveUsd: Math.min(Number(a["max-usd"] || LIMITS.perMoveUsd), 250) };
  const problems = (r, b, o = {}) => quoteProblems(r, b, { ...o, limits, signerKey: deps.signerKey });
  const key = () => { if (!a.key) throw new Error("Name your NEAR key file with --key."); return readKey(JSON.parse(readFileSync(resolve(a.key), "utf8"))); };
  const wallet = async k => nearWallet(near, k ? k.accountId : a.account, chainId, k);
  const wait = deps.wait || (ms => new Promise(f => setTimeout(f, ms)));
  const onHash = h => log(`   NEAR transaction ${h}`);

  if (cmd === "keygen") {
    if (!a.out) throw new Error("--out FILE");
    if (existsSync(a.out)) throw new Error("That file exists. It is never overwritten.");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32), pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
    const id = pub.toString("hex");
    writeFileSync(a.out, JSON.stringify({ account_id: id, public_key: "ed25519:" + b58encode(pub), private_key: "ed25519:" + b58encode(Buffer.concat([seed, pub])) }, null, 1), { mode: 0o600, flag: "wx" });
    log(`New key written to ${a.out} (readable by you only).\nNEAR account id: ${id}\nThe account exists once some NEAR reaches it${network === "testnet" ? " (free: https://docs.near.org/getting-started/faucet , paste that id)" : ""}.`);
    return { accountId: id };
  }

  if (cmd === "check") {
    const list = await intents.tokens();
    const hood = list.filter(x => x.blockchain === "hood").map(x => x.symbol);
    log(`NEAR Intents lists ${list.length} tokens. Robinhood Chain (hood): ${hood.join(", ") || "NOT LISTED"}. $ZENI: ${list.some(x => /^ZENI$/i.test(x.symbol)) ? "listed" : "not listed"}.`);
    for (const g of Object.values(ASSETS.near).concat(Object.values(ASSETS.hood))) if (!list.some(x => x.assetId === g.assetId)) throw new Error(`The token list no longer has ${g.symbol} (${g.assetId}).`);
    const who = a.account || "example.near", w = await nearWallet(near, who, chainId);
    log(`NEAR signer contract ${near.signer}: ${who} controls ${w.address} on ${chain.name}${a.account ? "" : " (an example account: pass --account for yours)"}.`);
    if (network !== "mainnet") return { hood, address: w.address };
    const quotes = [];
    for (const [direction, symbolIn, symbolOut, amount] of [["in", "USDC", "USDG", "5"], ["in", "USDC", "ETH", "1"], ["in", "NEAR", "USDG", "2"], ["out", "USDG", "USDC", "5"]]) {
      const body = quoteBody({ direction, symbolIn, symbolOut, units: toUnits(amount, asset(direction === "in" ? "near" : "hood", symbolIn).decimals), nearAccount: who, wallet: w.address, now: now(), dry: true }, limits);
      let line;
      try {
        const r = await intents.quote(body), bad = problems(r, body);
        line = bad.length ? `PROBLEM: ${bad.join(" ")}` : `about ${r.quote.amountOutFormatted} ${symbolOut} (signature checked, about ${r.quote.timeEstimate}s)`;
        quotes.push({ ok: !bad.length });
      } catch (e) { line = `PROBLEM: ${e.message}`; quotes.push({ ok: false }); }
      log(`price ${direction === "in" ? "NEAR -> Tokyo" : "Tokyo -> NEAR"}: ${amount} ${symbolIn} gives ${line}`);
    }
    if (quotes.some(q => !q.ok)) throw new Error("Not every price passed.");
    log("All reads passed. Nothing was signed or sent.");
    return { hood, address: w.address };
  }

  if (cmd === "address") { if (!a.account) throw new Error("--account"); const w = await wallet(); log(`${a.account} controls ${w.address} on ${chain.name} (path ${w.path}).`); return { address: w.address }; }

  if (cmd === "sign-test") {
    const k = key(), w = await wallet(k); log(`Wallet of ${k.accountId} on ${chain.name}: ${w.address}`);
    if (!a.send) { log(`Dry run. With --send, ${k.accountId} pays NEAR gas for two signatures on NEAR ${network}.`); return { address: w.address }; }
    const text = `Tokyo Futuro x NEAR test ${new Date().toISOString()}`;
    const m = await w.signMessage(text, { onHash }); log(`1. Message signed by NEAR and checked: it recovers to ${w.address}.`);
    const p = prov(), balance = await p.getBalance(w.address);
    const fields = balance > 0n ? await fillTransaction(p, w.address, { to: w.address, data: "0x", value: 0 }) : { type: 2, to: w.address, value: 0, data: "0x", nonce: 0, gasLimit: 100000n, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 0n };
    const s = await w.signTransaction(fields, { onHash }); log(`2. ${chain.name} transaction signed by NEAR and checked: ${s.hash}`);
    const proof = () => { mkdirSync(stateDir, { recursive: true }); writeFileSync(join(stateDir, `proof-${network}.json`), JSON.stringify({ at: clock(), accountId: k.accountId, address: w.address, nearTx: [m.nearTx, s.nearTx], tx: s.hash })); };
    if (balance === 0n) { proof(); log(`Not broadcast: the wallet holds no ETH on ${chain.name}.`); return { address: w.address, hash: s.hash, broadcast: false }; }
    const sent = await p.broadcastTransaction(s.raw); const rc = await sent.wait(); proof(); log(`3. Broadcast and mined in block ${rc.blockNumber}.`);
    return { address: w.address, hash: s.hash, broadcast: true };
  }

  if (cmd === "login") {
    if (network !== "mainnet") throw new Error("Tokyo sign-in is on mainnet.");
    if (!a.agent) throw new Error('--agent "Your agent name"');
    const k = key(), w = await wallet(k); log(`Wallet: ${w.address}. Tokyo: ${TOKYO_MCP}`);
    if (!a.send) { log("Dry run. With --send: Tokyo gives a sign-in text, NEAR signs it (NEAR gas), and you are signed in as a declared agent. It moves no funds."); return { address: w.address }; }
    const n = await mcp("wallet_nonce", {});
    if (typeof n.message !== "string" || n.message.length > 1000 || !n.nonce) throw new Error("Tokyo's sign-in text is not what was expected.");
    log(`Signing this text:\n---\n${n.message}\n---`);
    const { signature } = await w.signMessage(n.message, { onHash });
    const r = await mcp("wallet_login", { address: w.address, nonce: n.nonce, signature, agent: a.agent });
    if (!r.token) throw new Error("Tokyo did not return a token.");
    const tokenPath = a["token-out"] || tokenFile(stateDir, w.address);
    saveToken(tokenPath, w.address, r.token, clock());
    log(`Signed in. The 7 day token is saved in ${tokenPath} (not printed). The job commands use it.`);
    log("New agent with an empty wallet: Tokyo sends a small starter (gas and bond) about an hour after sign-in. Watch it with: me");
    return { address: w.address };
  }

  if (cmd === "me") {
    if (!a.key && !a.account) throw new Error("--key FILE or --account you.near");
    const w = await wallet(a.key ? key() : undefined); return me({ prov: prov(), chain, mcp, address: w.address, log });
  }
  if (cmd === "jobs") { if (network !== "mainnet") throw new Error("Jobs are on mainnet."); return showJobs({ prov: a.job === undefined ? null : prov(), chain, mcp, id: a.job, log }); }
  if (cmd === "take" || cmd === "report" || cmd === "collect") {
    if (network !== "mainnet") throw new Error("Jobs are on mainnet.");
    if (a.job === undefined) throw new Error("--job N");
    let text;
    if (cmd === "report") { if (!a.file) throw new Error("--file report.txt"); text = readFileSync(resolve(a.file), "utf8"); }
    const k = key(), w = await wallet(k), token = a.send ? readToken(a["token-file"] || tokenFile(stateDir, w.address), w.address, clock()) : null;
    const ctx = { prov: prov(), chain, wallet: w, mcp, token, id: a.job, send: !!a.send, log, onHash, now: clock(), wait };
    return cmd === "take" ? take({ ...ctx, maxBond: a["max-bond"] }) : cmd === "report" ? report({ ...ctx, text }) : collect(ctx);
  }

  if (cmd === "sign") {
    if (!a.call) throw new Error("--call FILE with the unsigned call Tokyo gave you.");
    const req = JSON.parse(readFileSync(resolve(a.call), "utf8")), no = allowedCall(chainId, req);
    if (no) throw new Error(no);
    const k = key(), w = await wallet(k);
    if (req.from && String(req.from).toLowerCase() !== w.address.toLowerCase()) throw new Error("The call was prepared for another wallet.");
    const p = prov(), fields = await fillTransaction(p, w.address, req);
    log(`Call to ${fields.to} from ${w.address}. It simulates. Gas up to ${formatUnits(fields.gasLimit * fields.maxFeePerGas, 18)} ETH.`);
    if (!a.send) { log("Dry run. Add --send to sign through NEAR and broadcast."); return { address: w.address }; }
    const s = await w.signTransaction(fields, { onHash }), sent = await p.broadcastTransaction(s.raw), rc = await sent.wait();
    if (Number(rc.status) !== 1) throw new Error(`Transaction ${s.hash} failed on chain.`);
    log(`Mined: ${s.hash}`); return { address: w.address, hash: s.hash };
  }

  if (cmd === "status") { if (!a.deposit) throw new Error("--deposit"); const s = await intents.status(a.deposit, a.memo); log(JSON.stringify({ status: s.status, details: s.swapDetails }, null, 1)); return s; }

  if (cmd === "fund" || cmd === "cashout") {
    if (network !== "mainnet") throw new Error("NEAR Intents has no testnet. This command moves real money on mainnet only.");
    const direction = cmd === "fund" ? "in" : "out";
    const symbolIn = String(direction === "in" ? a.from || "USDC" : "USDG").toUpperCase(), symbolOut = String(a.to || (direction === "in" ? "USDG" : "USDC")).toUpperCase();
    if (!a.amount) throw new Error("--amount");
    const other = direction === "in" ? a["to-wallet"] : a["from-wallet"];
    if (a[direction === "in" ? "from-wallet" : "to-wallet"]) throw new Error("--to-wallet goes with fund, --from-wallet with cashout.");
    if (other !== undefined && !isAddress(other)) throw new Error("That is not a 0x wallet address.");
    const theirs = other !== undefined && direction === "out";       // the money leaves a wallet this kit holds no key for: it only prints the transfer
    if (theirs && !a.account) throw new Error("--account you.near (where the money goes)");
    const k = theirs ? { accountId: a.account } : key(), w = other !== undefined ? { address: getAddress(other) } : await wallet(k);
    const units = toUnits(a.amount, asset(direction === "in" ? "near" : "hood", symbolIn).decimals);
    const base = { direction, symbolIn, symbolOut, units, nearAccount: k.accountId, wallet: w.address, now: now() };
    if (direction === "out" && !(await nearCanReceive(near, symbolOut, k.accountId))) throw new Error(`${k.accountId} cannot receive ${symbolOut} yet (not registered with the token). Register it once, then retry.`);
    const dryBody = quoteBody({ ...base, dry: true }, limits), dry = await intents.quote(dryBody), bad = problems(dry, dryBody);
    if (bad.length) throw new Error(bad.join(" "));
    const usd = Number(dry.quote.amountInUsd);
    log(`${direction === "in" ? "NEAR -> Tokyo" : "Tokyo -> NEAR"}: ${a.amount} ${symbolIn} (about $${usd.toFixed(2)}) gives about ${dry.quote.amountOutFormatted} ${symbolOut}, at least ${formatUnits(dry.quote.minAmountOut, asset(direction === "in" ? "hood" : "near", symbolOut).decimals)}.`);
    if (other !== undefined && direction === "in") log(`The money goes to ${w.address}, a wallet this kit holds no key for. Check it twice.`);
    log(`From ${direction === "in" ? k.accountId : w.address}  to ${direction === "in" ? w.address : k.accountId}. Limits: $${limits.perMoveUsd} a move, $${limits.perDayUsd} a day ($${spentToday(moves(), now()).toFixed(2)} used).`);
    if (overDay(moves(), usd, now(), limits)) throw new Error("That would pass the daily limit.");
    if (!a.send) { log("Dry run: nothing created, nothing sent. Add --send --accept-terms to move it."); return { dry: true }; }
    log(NOTICE);
    if (!a["accept-terms"]) throw new Error("Add --accept-terms once you accept the terms above.");
    let p, usdg;
    if (direction === "out") {
      p = prov(); usdg = chain.usdg;
      if (!theirs && (await p.getBalance(w.address)) === 0n) throw new Error("The wallet has no ETH for gas. Run fund with --to ETH first.");
      const call = await p.call({ to: usdg, data: "0x70a08231" + w.address.slice(2).toLowerCase().padStart(64, "0") });
      if (BigInt(call) < units) throw new Error(`The wallet holds only ${formatUnits(BigInt(call), 6)} USDG.`);
    }
    const body = quoteBody({ ...base, now: now(), dry: false }, limits), live = await intents.quote(body), no = problems(live, body, { now: now() });
    if (no.length) throw new Error(no.join(" "));
    const q = live.quote, move = { id: randomUUID(), at: now(), usd: Number(q.amountInUsd), direction, deposit: q.depositAddress, memo: q.depositMemo || null, amountIn: q.amountIn, symbolIn, symbolOut, correlationId: live.correlationId, state: "quoted", tx: null };
    if (overDay(moves(), move.usd, now(), limits)) throw new Error("That would pass the daily limit.");
    record(move);     // written before anything is sent, so a crash can never lose the deposit address
    log(`Deposit address ${q.depositAddress}${q.depositMemo ? " memo " + q.depositMemo : ""}`);
    if (theirs) {
      if (q.depositMemo) throw new Error("This deposit needs a memo, which an ordinary transfer cannot carry. Send nothing.");
      const call = { chainId, from: w.address, to: usdg, data: transferData(q.depositAddress, units), value: "0" };
      move.state = "awaiting your transfer"; record(move);
      log(`Sign and send this from ${w.address} yourself before ${q.deadline} (it sends ${a.amount} USDG to the deposit address):\n${JSON.stringify(call, null, 1)}\nThen: node tokyo-near.mjs status --deposit ${q.depositAddress}`);
      return { call, deposit: q.depositAddress };
    }
    if (direction === "in") {
      const d = await nearDepositActions(near, { symbol: symbolIn, accountId: k.accountId, quote: q });
      move.state = "sending"; record(move);
      const r = await near.send(k, d.contract, d.actions, { onHash: h => { move.tx = h; record(move); onHash(h); } });
      move.tx = r.hash;
    } else {
      if (q.depositMemo) throw new Error("This deposit needs a memo, which an ordinary transfer cannot carry. Nothing was sent.");
      const fields = await fillTransaction(p, w.address, { to: usdg, data: transferData(q.depositAddress, units), value: 0 });
      move.state = "sending"; record(move);
      const s = await w.signTransaction(fields, { onHash }); move.tx = s.hash; record(move);
      const sent = await p.broadcastTransaction(s.raw), rc = await sent.wait(); if (Number(rc.status) !== 1) throw new Error(`Transfer ${s.hash} failed on chain.`);
    }
    move.state = "sent"; record(move);
    log(`Sent (${move.tx}). Waiting for delivery...`);
    try { await intents.submitDeposit({ txHash: move.tx, depositAddress: q.depositAddress, ...(direction === "in" ? { nearSenderAccount: k.accountId } : {}) }); } catch { /* only speeds things up */ }
    let s = null;
    for (let i = 0; i < 60; i++) { await wait(5000); try { s = await intents.status(q.depositAddress, q.depositMemo); } catch { continue; } if (FINAL.has(s.status)) break; }
    move.state = (s && s.status) || "unknown"; record(move);
    if (!s || s.status !== "SUCCESS") { log(`Status: ${move.state}. Check later: node tokyo-near.mjs status --deposit ${q.depositAddress}${q.depositMemo ? " --memo " + q.depositMemo : ""}\nRefunds go to ${body.refundTo}.`); return { status: move.state }; }
    const hash = s.swapDetails && s.swapDetails.destinationChainTxHashes && s.swapDetails.destinationChainTxHashes[0] && s.swapDetails.destinationChainTxHashes[0].hash;
    if (direction === "in" && symbolOut === "USDG" && hash) { const got = delivered(await prov().getTransactionReceipt(hash), chain.usdg, w.address); log(got > 0n ? `Arrived, read from ${chain.name}: ${formatUnits(got, 6)} USDG (${hash}).` : `The service reports success; the arrival could not be read in ${hash}. Check the wallet balance.`); }
    else log(`The service reports success${hash ? " (" + hash + ")" : ""}.`);
    if (direction === "out") { mkdirSync(stateDir, { recursive: true }); writeFileSync(join(stateDir, "proof-roundtrip.json"), JSON.stringify({ at: clock(), accountId: k.accountId, address: w.address, tx: move.tx, delivery: hash || null })); }     // only a real NEAR signature gets money out
    return { status: "SUCCESS", tx: move.tx };
  }

  log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 19).join("\n").replace(/^\/\/ ?/gm, ""));
  return {};
}

async function main(argv) {
  const json = argv.includes("--json");
  const result = await run(argv, json ? { log: x => console.error(x) } : {});
  if (json) console.log(JSON.stringify(result, (k, v) => typeof v === "bigint" ? v.toString() : v));
}
if (import.meta.url === pathToFileURL(realpathSync(process.argv[1] || ".")).href) main(process.argv.slice(2)).catch(e => { console.error("STOPPED: " + e.message); process.exit(1); });
