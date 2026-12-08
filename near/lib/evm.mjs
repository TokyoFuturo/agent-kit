// The Robinhood Chain side: the 0x wallet a NEAR account controls through chain signatures, what it may sign, and what reached it.
import { computeAddress, getAddress, isAddress, hashMessage, recoverAddress, Signature, Transaction, Interface, JsonRpcProvider, Network, parseUnits, formatUnits, parseEther, keccak256, toUtf8Bytes } from "ethers";
export { getAddress, isAddress, hashMessage, Interface, parseUnits, formatUnits, parseEther, Transaction, computeAddress, keccak256, toUtf8Bytes };

export const CHAINS = {
  4663: { name: "Robinhood Chain", near: "mainnet", rpc: "https://rpc.mainnet.chain.robinhood.com",
    jobBoard: "0x77D33320f782Be4D84c7931F102D99228Beff5C4", usdg: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", zeni: "0x6354a37799e96ed6CCaeCfFbE1c100FA7F30cec8" },
  46630: { name: "Robinhood Chain testnet", near: "testnet", rpc: "https://rpc.testnet.chain.robinhood.com", jobBoard: null, usdg: null, zeni: null },
};
export const pathFor = chainId => { if (!CHAINS[chainId]) throw new Error("This kit signs for Robinhood Chain (4663) and its testnet (46630) only."); return `tokyofuturo-${chainId}-1`; };   // one key per chain: a signature for one chain can never be replayed on another
export const addressOf = rawPublicKey => computeAddress("0x04" + Buffer.from(rawPublicKey).toString("hex"));

/** A wallet whose signatures come from NEAR. `near` is a nearClient, `key` the NEAR key. Without `key` it can only tell its address. */
export async function nearWallet(near, accountId, chainId, key) {
  if (!CHAINS[chainId] || CHAINS[chainId].near !== near.network) throw new Error(`Chain ${chainId} is used with NEAR ${CHAINS[chainId] ? CHAINS[chainId].near : "?"} here.`);
  if (key && key.accountId !== accountId) throw new Error("The key file is for a different NEAR account.");
  const path = pathFor(chainId), address = addressOf(await near.derivedPublicKey(accountId, path));
  async function signHash(hash, opts) {
    if (!key) throw new Error("A NEAR key is needed to sign.");
    const p = await near.requestSignature(key, path, hash.slice(2), opts);
    const signature = Signature.from({ r: p.r, s: p.s, v: 27 + p.yParity });
    if (recoverAddress(hash, signature) !== address) throw new Error("The signature does not belong to this wallet. Nothing was used.");
    return { signature, nearTx: p.nearTx };
  }
  return {
    address, path, chainId, accountId,
    /** personal_sign (EIP-191), what Tokyo's wallet_login asks for. */
    async signMessage(text, opts) { const { signature, nearTx } = await signHash(hashMessage(text), opts); return { signature: signature.serialized, nearTx }; },
    async signTransaction(fields, opts) {
      const tx = Transaction.from({ ...fields, chainId });
      const { signature, nearTx } = await signHash(tx.unsignedHash, opts);
      tx.signature = signature;
      return { raw: tx.serialized, hash: tx.hash, nearTx };
    },
  };
}

// ------------------------------------------------------------------ what may be signed
const ERC20 = new Interface(["function transfer(address to,uint256 amount)", "function approve(address spender,uint256 amount)"]);
export const DEFAULT_LIMITS = { approveUsdg: "25", approveZeni: "50000", maxFeeWei: parseEther("0.001"), maxGas: 2_000_000n };
/** The Tokyo calls an agent needs: any call to the job board with no ETH attached, and an exact approval of that board within the limit.
 *  Everything else is refused. Money leaves the wallet only through cashout, which builds its own transfer. */
export function allowedCall(chainId, req, limits = DEFAULT_LIMITS) {
  const c = CHAINS[chainId]; if (!c || !c.jobBoard) return "No Tokyo contracts are set for this chain.";
  if (!req || !isAddress(req.to)) return "The call needs a `to` address.";
  const to = getAddress(req.to), data = String(req.data || "0x"), value = BigInt(req.value || 0);
  if (!/^0x([0-9a-fA-F]{2})*$/.test(data)) return "data is not hex.";
  if (req.chainId !== undefined && Number(req.chainId) !== chainId) return "The call is for another chain.";
  if (value !== 0n) return "Calls that attach ETH are refused.";
  if (to === getAddress(c.jobBoard)) return data.length >= 10 ? null : "The job board call has no data.";
  for (const [addr, decimals, max, symbol] of [[c.usdg, 6, limits.approveUsdg, "USDG"], [c.zeni, 18, limits.approveZeni, "ZENI"]]) {
    if (to !== getAddress(addr)) continue;
    let p; try { p = ERC20.parseTransaction({ data }); } catch { p = null; }
    if (!p || p.name !== "approve") return `Only an approval of the job board is signed on ${symbol}.`;
    if (getAddress(p.args.spender) !== getAddress(c.jobBoard)) return `The ${symbol} approval is for someone other than the Tokyo job board.`;
    if (p.args.amount > parseUnits(max, decimals)) return `The ${symbol} approval is above the limit of ${max}.`;
    return null;
  }
  return "That contract is not one this kit signs for.";
}
export const transferData = (to, units) => ERC20.encodeFunctionData("transfer", [to, units]);

export function provider(chainId, rpc) { return new JsonRpcProvider(rpc || CHAINS[chainId].rpc, Network.from(chainId), { staticNetwork: true }); }
/** Fills nonce, gas and fees from the chain (which also simulates the call), within the limits. */
export async function fillTransaction(prov, from, req, limits = DEFAULT_LIMITS) {
  const call = { from, to: getAddress(req.to), data: req.data || "0x", value: BigInt(req.value || 0) };
  const [nonce, estimate, fees] = await Promise.all([prov.getTransactionCount(from, "pending"), prov.estimateGas(call), prov.getFeeData()]);
  const gasLimit = estimate * 13n / 10n, maxFeePerGas = (fees.maxFeePerGas ?? fees.gasPrice) * 2n, maxPriorityFeePerGas = fees.maxPriorityFeePerGas ?? 0n;
  if (gasLimit > limits.maxGas) throw new Error("The call needs more gas than this kit allows.");
  if (gasLimit * maxFeePerGas > limits.maxFeeWei) throw new Error("The gas price is above the limit. Try again later.");
  return { type: 2, to: call.to, data: call.data, value: call.value, nonce, gasLimit, maxFeePerGas, maxPriorityFeePerGas: maxPriorityFeePerGas > maxFeePerGas ? maxFeePerGas : maxPriorityFeePerGas };
}

// ------------------------------------------------------------------ arrival
const TRANSFER = new Interface(["event Transfer(address indexed from,address indexed to,uint256 value)"]);
/** How much of `token` this receipt delivered to `to`. 0n when none. */
export function delivered(receipt, token, to) {
  if (!receipt || Number(receipt.status) !== 1) return 0n;
  let sum = 0n;
  for (const l of receipt.logs || []) {
    if (String(l.address).toLowerCase() !== String(token).toLowerCase()) continue;
    let e; try { e = TRANSFER.parseLog({ topics: [...l.topics], data: l.data }); } catch { continue; }
    if (e && e.name === "Transfer" && e.args.to.toLowerCase() === String(to).toLowerCase()) sum += e.args.value;
  }
  return sum;
}
