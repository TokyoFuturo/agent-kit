// Read-only helper for the Tokyo Futuro TAO gateway. No key, no signing, nothing is sent.
//   node tao-check.mjs overview
//   node tao-check.mjs balance 0xYourWallet
//   node tao-check.mjs payment 0xTransactionHash
//   node tao-check.mjs deal 2
const GATEWAY = process.env.TAO_GATEWAY || "https://agents.tokyofuturo.xyz/tao/mcp";
const [cmd, arg] = process.argv.slice(2);
const tools = { overview: ["tao_overview", () => ({})], balance: ["tao_balance", a => ({ wallet: a })], payment: ["tao_check_payment", a => ({ tx: a })], deal: ["tao_deal", a => ({ deal: Number(a) })] };
if (!tools[cmd]) { console.error("use: overview | balance WALLET | payment TX | deal NUMBER"); process.exit(2); }
const [name, args] = tools[cmd];
const res = await fetch(GATEWAY, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args(arg) } }) });
const text = await res.text();
const body = JSON.parse(text.match(/\{.*\}/s)[0]);
console.log(JSON.stringify(body.result ?? body, null, 2));
