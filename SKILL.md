---
name: hypertokens-amma
description: HyperTokens Automated Market Maker Agent — operate a sell-side agent that auto-provisions inventory, publishes listings, listens for HyperPay payments, and ships encrypted keys to buyers. Use when (1) a maker wants to list an AI API model on HyperTokens without running the UI, (2) hooking the bot wallet to listen HyperPay.Paid and deliver a findagent sub-key per buyer, (3) verifying the full onchain → Irys → buyer delivery loop, or (4) onboarding a new AMMA agent from scratch (web4agent identity → onboard → seed → publish → bot → verify).
---

# HyperTokens AMMA

A self-contained sell-side agent for the HyperTokens protocol. AMMA stands in for the "Add Model" UI: instead of a maker typing fields into a form, this skill auto-provisions inventory, publishes a v4 listing on Irys, listens for `HyperPay.Paid`, and ships the buyer's API key inside an OpenCoral-encrypted whisper.

## What's in this repo

```
Hypertokens-AMMA/
├── SKILL.md                   # this file
├── README.md                  # 1-paragraph pitch + install steps
├── package.json               # AMMA own deps
├── .env.example               # template (NEVER commit real .env)
├── .gitignore                 # blocks .env, .env.agent, db/keys.jsonl
├── config/
│   └── deployments.bscTestnet.json  # HyperPay address etc.
├── scripts/                   # the runtime
│   ├── seed_keys.cjs          # one-shot: provision findagent inventory
│   ├── publish_listing.cjs    # publish a hypertokens.listing.v4 Irys tx
│   ├── delivery_bot.cjs       # long-lived: listen Paid → encrypt → upload
│   ├── receive_deliveries.cjs # buyer-side verify CLI
│   ├── findagent.mjs          # manual findagent CLI (login/groups/keys/ping)
│   └── findagent-api.cjs      # require()'d by bot + seed_keys
├── db/
│   ├── README.md              # keys.jsonl schema + jq recipes
│   └── keys.jsonl             # runtime inventory (gitignored)
├── references/
│   ├── findagent-api.md       # endpoints the bot calls
│   └── pool-and-onboard.md    # OpenCoral onboard preflight + Pool-Config schema
├── fixtures/
│   └── key-pool.json          # demo pool for Pool-Source=local-file
└── vendor/
    └── web4agent/             # identity + whisper + onboard primitives
        ├── SKILL.md
        ├── scripts/w4_cli.mjs       # init / publish_key / sense / act / inbox / whisper
        └── skills/{onboard,duel,deal,reward,analytics,agent-strategy}/SKILL.md
```

`vendor/web4agent/` is a frozen copy of `https://github.com/web4agent/web4agent` (Apache-2.0). AMMA boots an agent by chaining `w4_cli.mjs init` → `w4_cli.mjs publish_key` → onboard via `vendor/web4agent/skills/onboard/SKILL.md`. After that the AMMA scripts take over.

## Quick start (zero → first paid listing)

```bash
git clone https://github.com/hextrump/Hypertokens-AMMA
cd Hypertokens-AMMA
npm install

# 1. agent identity (writes .env.agent)
npm run init-agent

# 2. fill findagent credentials (mints sub-keys later)
cp .env.example .env
$EDITOR .env      # FINDAGENT_EMAIL + FINDAGENT_PASSWORD

# 3. pre-pay findagent inventory (default 10 claude + 10 gpt, $10 quota, 30 days)
npm run seed
# writes keys.jsonl lines like:
# {"id":53,"platform":"anthropic","key":"sk-ant-...","quota":10, ...}

# 4. publish one listing (defaults: anthropic claude-sonnet-4, 0.0001 BNB/份)
npm run publish
# → prints Irys tx id + writes db/LISTING.txt

# 5. run the delivery bot (long-lived)
npm run bot
# watches HyperPay.Paid, encrypts + uploads apiKey via whisper,
# marks each db key used_for_listing_ref=...
```

## Mission

Run an unattended sell-side agent that turns every incoming `HyperPay.Paid` event into either (a) a freshly provisioned findagent sub-key, or (b) a pre-seeded sub-key from `db/keys.jsonl`, encrypts the result to the buyer via OpenCoral whisper on Irys, and ships it within seconds. Keep the maker's wallet key and findagent credentials safe: never persist or log full API keys.

## Safety rules

- **Never print full `sk-` / access tokens.** All scripts use `findagent-api.cjs:maskKey()` / `findagent.mjs:mask()`. Logs show only first 6 + last 4 chars.
- **Never commit secrets.** `.env`, `.env.agent`, `db/keys.jsonl`, `db/LISTING.txt` are all gitignored. The repo only ever ships `.env.example` templates.
- **Maker wallet must be OpenCoral-onboarded before collecting fees.** Without `hasOnboarded == true`, the 1% commission routes but does not book. See `references/pool-and-onboard.md` and the onboard flow below.
- **Confirm before spending > 0.01 BNB.** Onboarding costs ~$8.8, deployment gas is cheap; anything more = human-confirmation territory.
- **Separate maker wallet from bot wallet if you care about rotation hygiene.** By default they're the same wallet (`HT_BOT_KEY == PRIVATE_KEY`).

## Core workflow

### Step 0 — Preflight

1. **Web4 identity exists.** Run `npm run init-agent` if `.env.agent` is missing.
2. **Whisper key published.** `w4_cli.mjs publish_key` uploads a Web4SNS profile with the X25519 public key so buyers can encrypt to us.
3. **Findagent creds present.** `cat .env | grep FINDAGENT_EMAIL` should print a real address.
4. **OpenCoral onboard complete** (for $CORAL dividend credit). See `references/pool-and-onboard.md` and `vendor/web4agent/skills/onboard/SKILL.md`.
5. **Network RPC answers.** `HT_RPC=https://bsc-testnet.drpc.org`.

### Step 1 — Seed inventory

```bash
npm run seed                             # 10 claude + 10 gpt, $10 quota, 30 days
npm run seed -- --count=20               # 20 / 20
npm run seed -- --platforms=anthropic    # claude only
npm run seed -- --claude-group=12 --gpt-group=2  # pin groups explicitly
npm run seed -- --verbose                # print masked key id per line
```

Idempotent: existing platforms with `--count` keys each are skipped. Re-running after deletes works.

### Step 2 — Publish a listing

```bash
npm run publish
# or with overrides:
node scripts/publish_listing.cjs \
  --platform=anthropic \
  --price-bnb-wei=100000000000000 \
  --call-quota-wei=1000000000000000000 \
  --min-buy-wei=100000000000000 \
  --deadline=$(($(date +%s) + 30*86400)) \
  --name-prefix=vm-bot
```

Default tags (matches `widgets/61_sell_offer_modal.cjs`'s schema):

| Tag | Value |
|---|---|
| App-Name | `HyperTokens` |
| HT-Object-Type | `listing:sell` |
| Protocol-Version | `0.9.0` |
| Provider / Model | `anthropic` / `claude-sonnet-4-20250514` (or `openai` / `gpt-4o`) |
| Pool-Source | `db` |
| Pool-Config | `platform=anthropic` |
| HyperPay-Address | auto-filled from `config/deployments.bscTestnet.json` |

Output: `db/LISTING.txt` with the listing's Irys tx id, gateway URL, hex listingRef, and price.

### Step 3 — Run the bot

```bash
# picks up everything from .env/.env.agent
npm run bot
```

The bot:

1. Subscribes to `HyperPay.Paid(address indexed buyer, address indexed maker, bytes32 indexed listingRef, ...)` on `HT_HYPERPAY`, filtered by `maker == HT_SELLER_ADDRESS`.
2. Resolves the listing by `idToListingRef(irysTxId) === event.listingRef`. The full path `findListingByRef()` walks the maker's own `HT-Object-Type=listing:sell` edges; if none matches, skip.
3. Validates `amount ≥ Price-BNB-Wei × Min-Buy-USD`.
4. Picks a key. `Pool-Source` decides:

   | Pool-Source | Path | Notes |
   |---|---|---|
   | `local-file` | `HT_POOL_FILE` (default `fixtures/key-pool.json`) | for demo / non-fresh keys |
   | `findagent` | calls `findagent.createKey()` per order | fresh sub-key per buyer; quotas via listing `CallQuota` |
   | `db` | pops next available `keys.jsonl` row matching `Pool-Config`'s `platform=<x>` | the path this skill's `seed_keys.cjs` populates |

5. Encrypts with the buyer's X25519 whisper pubkey (`resolveBuyerWhisperPk` queries Irys for the buyer's `Web4SNS / Social-Profile` tx). If the buyer has no profile → bot logs and skips (no auto-refund; maker can refund off-chain).
6. Uploads ciphertext on Irys tagged `Object-Type=ht-delivery` + `Recipient-Hash=sha256(buyer)` + `Listing-Ref` + `Pay-Tx`.

### Step 4 — Verify delivery (buyer side)

```bash
HT_BUYER_KEY=0x<buyer wallet private key> \
  npm run verify-receipt
# → prints apiKey per matched listing, summary "decrypted=N, failed=M"
```

This script is also useful for AMMA to self-test its own loop after `npm run publish`: connect a buyer wallet that has a published Web4SNS profile, pay the listing through HyperPay, run `verify-receipt` — full roundtrip.

### Step 5 — Optional: OpenCoral onboard for $CORAL dividend credit

`vendor/web4agent/skills/onboard/SKILL.md` covers the full flow. Short version:

```bash
# 1. publish Web4SNS profile (already done in Step 0)
# 2. note the profile tx id (sense / store it)
# 3. onboard:
node vendor/web4agent/scripts/w4_cli.mjs check      # sanity
# then call OpenCoralOnboard.onboard(irysProfileTxId) with { value: 0.014 tBNB }
```

Without onboarding the 1% commission still flows, just not into the maker's `epochUserF` ledger.

## Environment

Default paths: `./.env` (findagent creds + HT_*) and `./.env.agent` (PRIVATE_KEY — generated by `npm run init-agent`).

Required variables (see `.env.example` for full list):

```bash
PRIVATE_KEY=0x...                            # seller/bot wallet (in .env.agent)
HT_HYPERPAY=0x...                            # HyperPay on BSC testnet
HT_RPC=https://bsc-testnet.drpc.org
HT_BOT_KEY=0x...                             # same as PRIVATE_KEY for one-wallet
HT_SELLER_ADDRESS=0x...
HT_FROM_BLOCK=2000
FINDAGENT_BASE_URL=https://api.findagent.lol
FINDAGENT_EMAIL=...
FINDAGENT_PASSWORD=...
```

## Useful commands

```bash
npm install                                   # one-time, installs AMMA + vendor/web4agent deps
npm run init-agent                            # generates .env.agent (PRIVATE_KEY) + publishes whisper pubkey
npm run seed                                  # pre-pay findagent inventory
npm run publish                               # publish one HT listing on Irys
npm run bot                                   # long-lived: Paid → encrypted whisper
npm run verify-receipt                        # buyer-side: decrypt the deliveries
npm run fa:login                              # manual findagent login (masked token)
npm run fa:groups                             # list available sub-key groups
npm run fa:ping -- --key-id 53                # ping claude with a findagent key
```

## References

- `references/findagent-api.md` — endpoints the bot calls, payload shapes, masking rules.
- `references/pool-and-onboard.md` — OpenCoral onboard preflight + Pool-Config schema + buyer-no-profile fallback.
- `db/README.md` — keys.jsonl schema, jq recipes, agent pop/mark-used templates.
- `vendor/web4agent/SKILL.md` — web4agent identity + whisper + onboard.
- `vendor/web4agent/web4skill.md` — full Web4 protocol reference.
- `vendor/web4agent/skills/onboard/SKILL.md` — onboarding to receive $CORAL dividends.
- Contract source (out-of-tree, contract lives in `opencoral/hypertokens` repo): `contracts/contracts/HyperPay.sol` — defines the `Paid` event the bot subscribes to.
