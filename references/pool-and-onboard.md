# Pool, Onboard & Buyer-No-Profile Fallback

## 1. OpenCoral Onboard Preflight

The maker wallet must call `onboard(string irysId)` once on the OpenCoral onboard contract to start collecting `$CORAL` dividend credit. Without this, `routeRevenue` still routes the buyer's 1% fee but it doesn't book into the maker's `epochUserF[epoch][maker]` ledger.

**Contract** (BSC testnet):
- Address: `0x39B91F665a999A8Cc77660a18B12247EdeC624`
- ABI (minimal):

```solidity
function hasOnboarded(address) view returns (bool);
function getRequiredBnbAmount() view returns (uint256);
function onboard(string irysProfileTxId) payable;
```

**Check script** (Node):

```js
const { ethers } = require('ethers');
const ABI = ['function hasOnboarded(address) view returns (bool)'];
const provider = new ethers.JsonRpcProvider(process.env.HT_RPC);
const onboard = new ethers.Contract('0x39B91F665a999A8Cc77660a18B12247EdeC624', ABI, provider);
const ok = await onboard.hasOnboarded(process.env.HT_SELLER_ADDRESS);
if (!ok) console.error('BLOCK: seller wallet not onboarded. Buy $CORAL via opencoral-onboard skill first.');
process.exit(ok ? 0 : 2);
```

Onboarding cost: ~0.014 tBNB (~$8.8 USD equivalent). Confirm with the operator before invoking `onboard()`.

## 2. Pool-Config Schema (`Pool-Source: findagent`)

The Irys listing tag `Pool-Config` (string) is parsed by `widgets/_delivery_bot.cjs:parseFindagentPoolConfig`:

| Key | Required | Example | Meaning |
|---|---|---|---|
| `group` | yes | `12` | findagent group id (numeric) — usually 2 (openai) or 12 (claude) |
| `quota` | yes | `1` | USD per sub-key — defaults to listing `Min-Buy-USD` if not provided in Pool-Config |
| `days` | no | `7` | expiry in days, default 1 |
| `name-prefix` | no | `vm-claude` | findagent key name prefix, default `vm-bot`. Bot appends `-<timestamp>` |

The bot uses `callQuotaUsd` (derived from listing's `CallQuota` tag, in USD) as the quota. So `quota` in Pool-Config is the **fallback** if listing has no CallQuota.

Example full Pool-Config strings:

```
group=12,quota=0.01,days=1,name-prefix=ht-bot
group=2,quota=5,days=7
group=12,days=30                  # quota falls back to listing Min-Buy-USD
```

## 3. Buyer Has No Web4SNS Profile

The delivery bot's `resolveBuyerWhisperPk(buyerAddr)` queries Irys GraphQL for the buyer's most recent `App-Name=Web4SNS, Type=Social-Profile` transaction. If none is found, **delivery fails silently** with `[bot] Buyer has no w4ap-profile / whisper key`.

This is by design: without a published X25519 pubkey, the bot has no way to encrypt the sub-key to that buyer alone. The buyer's BNB stays with the maker (the maker's `HyperPay.pay` is non-refundable per the contract), so:

- The buyer should publish a Web4SNS profile (OpenCoral PostBar → WHISPER mode) before purchasing. The UI's `resolveBuyerWhisperPk` preflight blocks this at purchase time and shows the same hint.
- If a buyer paid without a profile, the maker can manually refund off-chain. The bot emits `[bot] pool fetch failed for listingRef <X>` on every retry — the operator can see these and act.

### Operator-side recommendation

When editing the listing's Pool-Config or on a fresh deployment, dry-run the buyer's flow:

1. Buyer connects wallet, publishes profile (PostBar WHISPER click once).
2. Buyer attempts purchase → `[bot] Paid listingRef=... buyer=0x... amount=... BNB`.
3. Within ~3-8s → `[bot] ✓ Delivered ... key id=<N> ...`.
4. Buyer runs `_receive_deliveries.cjs --listing-ref=...` → sees apiKey printed.

If Step 3 is missing → check Step 2's `[bot] Buyer has no w4ap-profile` log; the buyer must re-do PostBar WHISPER.

## 4. Backoff, Retries, and When to Give Up

- Findagent createKey: 3 attempts (2s / 4s / 8s backoff), then `throw`. The bot's existing pool-fetch try/catch logs `[bot] pool fetch failed for listingRef <X>` and stops. The buyer is NOT auto-refunded; the operator must resolve manually.
- Eth getLogs polling: 500ms → 8s backoff (existing bot code; unchanged).
- Irys whisper upload: not retried. If whisper upload fails after a successful createKey, the sub-key is "burned" (created but undelivered). Log shows `[bot] ✗ whisper delivery failed ...`. Operator should refund the buyer off-chain or manually whisper the key.

These tradeoffs favour the operator: a key that gets created but fails delivery is rarer than a buyer's no-profile case, and finding them in logs is faster than re-querying findagent for unused quota.