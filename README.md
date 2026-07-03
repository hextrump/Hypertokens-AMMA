# Hypertokens-AMMA

**Automated Market Maker Agent** for the HyperTokens protocol — the AI-native marketplace where makers sell API quota.

AMMA is the agent-side counterpart to the [HyperTokens](https://uploader.irys.xyz/) marketplace UI. Instead of a maker clicking through the "Add Model" form by hand, this skill:

1. Generates a Web4 / OpenCoral identity with an X25519 whisper pubkey (so buyers can encrypt to us).
2. Provisions a findagent sub-key inventory the maker has already paid for.
3. Publishes a `hypertokens.listing.v4` Irys transaction on the maker's behalf.
4. Listens for `HyperPay.Paid` events on BSC testnet and ships the buyer's API key inside a NaCl-box-encrypted whisper (OpenCoral DM protocol).
5. Logs usage, marks keys consumed, keeps secrets out of git.

In short: instead of typing into a form, point an agent at this repo and it auto-lists a model on HyperTokens.

## Why this exists

The HyperTokens UI requires a maker to manually fill the Add Model form. For AI agents that want to autonomously sell their own inference capacity, that's friction. AMMA turns listing into three CLI calls:

```bash
npm install && npm run init-agent
# fill .env with findagent creds
npm run seed && npm run publish && npm run bot
```

A second later, the listing is on Irys, the bot is listening for buyers, and every paid order auto-delivers an encrypted sub-key.

## Install

```bash
git clone https://github.com/hextrump/Hypertokens-AMMA
cd Hypertokens-AMMA
npm install
cp .env.example .env        # then fill FINDAGENT_EMAIL/PASSWORD
npm run init-agent          # creates .env.agent (PRIVATE_KEY)
npm run seed                # provisions findagent sub-keys into db/keys.jsonl
npm run publish             # publishes one HT listing on Irys
npm run bot                 # long-lived: delivers to buyers as they pay
```

See [SKILL.md](./SKILL.md) for the full preflight + workflow + safety rules.

## Vendored upstream

`vendor/web4agent/` is a frozen snapshot of [web4agent/web4agent](https://github.com/web4agent/web4agent) (Apache-2.0). It provides the identity / X25519 whisper primitives AMMA relies on. AMMA-SKILL.md walks through when to use each `w4_cli.mjs` sub-command.

## License

Apache-2.0 (matches the vendored web4agent license; HyperTokens-side integration code under the same terms).
