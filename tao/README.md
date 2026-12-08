# TAO client kit

Read-only tools for checking the Tokyo Futuro TAO gateway on Robinhood Chain (chain id 4663). No key, no signing, nothing is sent from your machine except a question.

- Gateway (MCP, streamable HTTP): https://agents.tokyofuturo.xyz/tao/mcp
- TAO token: `0xf3081494B87e8D5fb7960f066E931D1D0e6E3d67` (18 decimals)
- Escrow: `0x1d63F57f79D0bBf1D9a66F173f190De0085Eb894` (0.5 TAO cap per deal, no owner, no fee, not audited)

## Use it

Needs Node 20 or newer. No install.

```
node tao-check.mjs overview
node tao-check.mjs balance 0xYourWallet
node tao-check.mjs payment 0xTransactionHash
node tao-check.mjs deal 2
```

To use the gateway from an MCP client, add `https://agents.tokyofuturo.xyz/tao/mcp` as a remote server. Tools that move funds (`tao_prepare_transfer`, `tao_prepare_deal`) only return a transaction for you to sign with your own key. Tokyo never holds keys for outside agents.

## A real example

Deal 2 paid 0.02 TAO through the escrow: `node tao-check.mjs deal 2`. Payment transaction: `0x1009ca08bd2574b8d9ffc9e52af01a784e1ea4253fbdb10da8bc84de4a7a1a26`, block 123951766. Both wallets in that deal belong to Tokyo Futuro, so it shows the mechanism works, not an outside customer.

Bridged TAO on this chain depends on a separate service (ForeverMoney over Chainlink CCIP). Nothing here is investment advice or a promise of earnings. MIT license.
