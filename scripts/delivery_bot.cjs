// delivery_bot.cjs
// HyperTokens × OpenCoral Whisper auto-delivery bot (AMMA sell-side core).
//
// 监听 HyperPay.Paid (event: buyer/maker/listingRef 三个 indexed) → 按 listingRef
// 匹配 bot 自己挂过的 listing → 从 key pool 拿一条 api_key → 用买家的
// OpenCoral whisper pubkey (X25519, NaCl box) 加密 → 上 Irys whisper →
// 标记 pool key 为 used。
//
// seller 跑在自家服务器 / 电脑 (background)。
//
// 用法 (配置在仓库根目录 .env / .env.agent 里, 见 .env.example):
//   node scripts/delivery_bot.cjs

const { ethers } = require('ethers');
// 必须用 @irys/sdk/node —— 默认 entry 会同时拉 ./web 那份(里面有 browser-only
// 全局访问,Node 跑会 hang)。Bot 走的是 NodeIrys, 跟 web bundle 无关。
//
// 另: Irys SDK 的 node/upload.js 顶层 require('inquirer') (8.x 异步 prompt 库)
// 在某些 Node 22 + Windows UNC 路径环境里会卡住。预先 require 一次 'inquirer'
// 走完它的异步初始化 (~9s),SDK 再 require 时直接命中 cache,就不会再卡。
require('inquirer');
const Irys = require('@irys/sdk/node').default;
const nacl = require('tweetnacl');
const bs58 = require('bs58');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// 仓库根目录 .env (findagent 账号 + HT_* 配置) 和 .env.agent (agent 钱包 PRIVATE_KEY,
// 与 vendor/web4agent 的 w4_cli.mjs init 生成的是同一份). dotenv 不覆盖已有 shell env.
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env.agent') });

// findagent-api 用 CommonJS 写但只通过 dynamic import 调用 (跟顶层 inquirer
// 一样,避免 ESM/CJS 互操作边界问题). 在 Pool-Source=findagent 分支才会真正用.
let _findagentApi = null;
async function _getFindagentApi() {
    if (_findagentApi) return _findagentApi;
    // path.resolve 取 findagent-api.cjs 的绝对 file URL
    const modPath = path.resolve(__dirname, 'findagent-api.cjs');
    _findagentApi = await import('file://' + modPath);
    return _findagentApi;
}

const CONFIG = {
  appName: 'HyperTokens',
  appVersion: '0.8.0',
  gateway: 'https://uploader.irys.xyz',
  graphql: 'https://uploader.irys.xyz/graphql',
  token: 'bnb', // BSC (BNB) chain
};

// ----- listingRef codec -----
// Irys tx id 是 base58 编码的 32 字节 (44 字符), 直接 bs58.decode 取 32 字节
// 即可作为 HyperPay.Paid 的 listingRef 参数。base64url 也会通过校验但不
// 对齐 32 字节 (33 字节), 兜底 keccak256(utf8(id)) 截断到 32 字节。
// 验证脚本见 scripts/_verify_listing_ref.cjs
function idToListingRef(irysTxId) {
    if (typeof irysTxId !== 'string' || !irysTxId) {
        throw new Error('idToListingRef: empty input');
    }
    try {
        const dec = bs58.decode(irysTxId);
        if (dec.length === 32) return '0x' + Buffer.from(dec).toString('hex');
    } catch (e) { /* fall through */ }
    // base64url 32-byte fallback
    try {
        const dec = Buffer.from(irysTxId.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
        if (dec.length === 32) return '0x' + dec.toString('hex');
    } catch (e) { /* fall through */ }
    // final fallback: hash it deterministically
    return ethers.id(irysTxId);
}

// ----- env -----
const ENV = {
  HYPERPAY: process.env.HT_HYPERPAY || '',
  ESCROW: process.env.HT_ESCROW || '0x3c6CF08388B125f602C95312fA9BF8708E138db0',
  // bot 用独立 RPC 避开 publicnode/binance 的 eth_getLogs 限流。前端 AppKit 用 drpc.org。
  RPC: process.env.HT_BOT_RPC || process.env.HT_RPC || 'https://bsc-testnet.drpc.org',
  BOT_KEY: process.env.HT_BOT_KEY, // bot wallet private key (== seller 通常)
  SELLER_ADDRESS: (process.env.HT_SELLER_ADDRESS || '').toLowerCase(), // 过滤
  POOL_FILE: process.env.HT_POOL_FILE || path.resolve(__dirname, '..', 'fixtures', 'key-pool.json'),
  // historical catch-up: bot 启动时从多少个区块前开始 scan events (默认 2000 ≈ 6.7h on BSC)
  FROM_BLOCK: parseInt(process.env.HT_FROM_BLOCK || '2000', 10),
  // eth_getLogs 限流时指数退避起点 (ms), 上限 8s(避免退避太长错过 swap)
  BACKOFF_MS: 500,
  BACKOFF_MAX_MS: 8000,
  // Pool-Source=findagent 时需要的 findagent 账号 (从 env 读, 不落盘).
  FINDAGENT_BASE_URL: process.env.FINDAGENT_BASE_URL || 'https://api.findagent.lol',
  FINDAGENT_EMAIL: process.env.FINDAGENT_EMAIL || '',
  FINDAGENT_PASSWORD: process.env.FINDAGENT_PASSWORD || '',
};

if (!ENV.BOT_KEY) {
  console.error('Missing HT_BOT_KEY env (bot wallet private key)');
  process.exit(1);
}

// ----- ABI -----
// HyperPay.Paid: buyer/maker/listingRef 都 indexed, 我们用 maker 作 topic 过滤 (server-side)
// event Paid(address indexed buyer, address indexed maker, bytes32 indexed listingRef, address token, uint256 amount, uint256 buyerTax, uint256 makerTax)
const HYPERPAY_ABI = [
  'event Paid(address indexed buyer, address indexed maker, bytes32 indexed listingRef, address token, uint256 amount, uint256 buyerTax, uint256 makerTax)',
];

// ----- helpers -----
function naclDecodeUtf8(arr) { return Buffer.from(arr).toString('utf8'); }
function naclEncodeBase64(arr) { return Buffer.from(arr).toString('base64'); }
function naclDecodeBase64(s) { return new Uint8Array(Buffer.from(s, 'base64')); }

// 用 sha256(wallet_privkey) → 32-byte seed → X25519 keypair (跟 OpenCoral PostBar 一致)
function deriveWhisperKey(privKey) {
  const seed = crypto.createHash('sha256').update(privKey).digest();
  return nacl.box.keyPair.fromSecretKey(new Uint8Array(seed));
}

function deriveWalletFromPrivKey(privKey) {
  return new ethers.Wallet(privKey).address.toLowerCase();
}

// ----- pool -----
function readPool() {
  if (!fs.existsSync(ENV.POOL_FILE)) return [];
  return JSON.parse(fs.readFileSync(ENV.POOL_FILE, 'utf8'));
}
function writePool(pool) {
  fs.writeFileSync(ENV.POOL_FILE, JSON.stringify(pool, null, 2));
}
function popPoolKey() {
  const pool = readPool();
  const idx = pool.findIndex(k => !k.used);
  if (idx < 0) return null;
  const k = pool[idx];
  k.used = true;
  k.usedAt = new Date().toISOString();
  writePool(pool);
  return k;
}

// 未来扩展:从 sub2api / custom endpoint 拿
async function fetchKeyFromRemote(source, config, packSizeUsd) {
  if (source === 'sub2api' || source === 'custom') {
    const res = await fetch(config, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ packSizeUsd }),
    });
    if (!res.ok) throw new Error(`Pool endpoint ${config} returned ${res.status}`);
    const j = await res.json();
    return j.key || j.apiKey;
  }
  return null;
}

// 解析 Pool-Config 字符串: "group=12,quota=0.01,days=1,name-prefix=ht-bot"
// 返回 {groupId, quota, days, namePrefix}; 解析失败抛错让上层 catch.
function parseFindagentPoolConfig(poolConfig) {
  const out = { groupId: null, quota: null, days: 1, namePrefix: 'vm-bot' };
  if (!poolConfig) throw new Error('findagent pool: missing Pool-Config');
  for (const part of poolConfig.split(',')) {
    const [k, v] = part.split('=').map(s => (s || '').trim());
    if (!k || !v) continue;
    if (k === 'group' || k === 'group_id') out.groupId = Number(v);
    else if (k === 'quota') out.quota = Number(v);
    else if (k === 'days') out.days = Number(v);
    else if (k === 'name-prefix') out.namePrefix = v;
  }
  if (!out.groupId) throw new Error('findagent pool: Pool-Config 缺 group=<id>');
  if (!out.quota) throw new Error('findagent pool: Pool-Config 缺 quota=<usd>');
  return out;
}

// 按需从 findagent 开一把 scoped sub-key. 3 次重试 + 指数退避 (2s→4s→8s).
// 返回 { key, id, meta } 或 throw — throw 由 handlePaid 的 try/catch 接住,
// 走 "[bot] pool fetch failed" 日志路径. 不写日志, 不写盘, 不进 inventory.
async function fetchKeyFromFindagent(poolConfig, callQuotaUsd) {
  const api = await _getFindagentApi();
  const cfg = parseFindagentPoolConfig(poolConfig);
  if (!ENV.FINDAGENT_EMAIL || !ENV.FINDAGENT_PASSWORD) {
    throw new Error('findagent pool: bot env 缺 FINDAGENT_EMAIL / FINDAGENT_PASSWORD');
  }
  const apiConfig = {
    baseUrl: ENV.FINDAGENT_BASE_URL,
    email: ENV.FINDAGENT_EMAIL,
    password: ENV.FINDAGENT_PASSWORD,
    envPath: 'env (FINDAGENT_*)',
  };
  const session = await api.login(apiConfig);
  // 用 listing 上的 Min-Buy-USD 对应额度, 没传就用 Pool-Config 里的 quota
  const quota = callQuotaUsd > 0 ? callQuotaUsd : cfg.quota;
  const body = {
    groupId: cfg.groupId,
    quota,
    days: cfg.days,
    name: `${cfg.namePrefix}-${Date.now()}`,
  };
  const BACKOFFS = [2000, 4000, 8000];
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const k = await api.createKey(body, session, apiConfig);
      if (!k || !k.key) throw new Error('createKey returned no key');
      // 安全: 完整 sk- 不进日志 (maskKey), 只回传必要字段
      return { key: k.key, id: k.id, meta: { source: 'findagent', groupId: cfg.groupId, quota, days: cfg.days, name: k.name } };
    } catch (e) {
      lastErr = e;
      console.warn(`[bot] findagent createKey attempt ${attempt + 1}/3 failed: ${e.message}`);
      if (attempt < 2) await new Promise(r => setTimeout(r, BACKOFFS[attempt]));
    }
  }
  throw lastErr || new Error('findagent createKey failed (no attempts?)');
}

// ----- Pool-Source: db -----
// 从 vendining-bot skill 的 db/keys.jsonl 顺序 pop 一把可用 key.
// poolConfig 格式: "platform=anthropic" (其它 key=value 忽略, 保留扩展空间).
// 原子写入: tmp + rename, 避免 bot 异常退出导致 jsonl 损坏.
function parseDbPoolConfig(poolConfig) {
  const out = { platform: null };
  if (!poolConfig) throw new Error('db pool: missing Pool-Config');
  for (const part of poolConfig.split(',')) {
    const [k, v] = part.split('=').map(s => (s || '').trim());
    if (k === 'platform' && v) out.platform = v;
  }
  if (!out.platform) throw new Error('db pool: Pool-Config 缺 platform=anthropic|openai');
  return out;
}

const DB_DEFAULT_PATH = path.resolve(__dirname, '..', 'db', 'keys.jsonl');

function readDbPool(dbPath) {
  if (!fs.existsSync(dbPath)) return [];
  return fs.readFileSync(dbPath, 'utf8')
    .split('\n')
    .filter(l => l.trim() && !l.startsWith('#'))
    .map(l => JSON.parse(l));
}

function writeDbPool(dbPath, rows) {
  const tmp = dbPath + '.tmp';
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, '# keys.jsonl — findagent vending-bot inventory, one JSON per line. gitignored.\n');
    for (const r of rows) fs.writeSync(fd, JSON.stringify(r) + '\n');
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, dbPath);
}

async function popFromDb(poolConfig, listingRefHex) {
  const cfg = parseDbPoolConfig(poolConfig);
  const dbPath = process.env.HT_VENDING_DB || DB_DEFAULT_PATH;
  if (!fs.existsSync(dbPath)) {
    throw new Error(`db pool: inventory not found at ${dbPath} (run hypertokens-vending-bot seed_keys.cjs first)`);
  }
  const rows = readDbPool(dbPath);
  const idx = rows.findIndex(r => r.platform === cfg.platform && !r.used_at && r.status === 'active');
  if (idx < 0) {
    throw new Error(`db pool: no available ${cfg.platform} key in inventory (${rows.filter(r => r.platform === cfg.platform).length} total, all used or inactive)`);
  }
  const picked = rows[idx];
  rows[idx] = Object.assign({}, picked, {
    used_at: new Date().toISOString(),
    used_for_listing_ref: listingRefHex,
  });
  writeDbPool(dbPath, rows);
  // 安全: 不打印完整 sk-, 让上层走 maskKey 路径
  return { key: picked.key, id: picked.id, meta: { source: 'db', platform: picked.platform, name: picked.name, quota: picked.quota, expires_at: picked.expires_at, used_for_listing_ref: listingRefHex } };
}

// ----- Irys: 上传 bot 自己的 whisper pubkey (w4ap-profile) -----
async function publishBotProfile(irys, chatKeys) {
  const pubKeyB58 = bs58.encode(chatKeys.publicKey);
  const cacheKey = `ht_bot_pubkey_${irys.address}`;
  if (process.env[cacheKey] === pubKeyB58) return;
  const profile = {
    type: 'w4ap-profile',
    updated: Date.now(),
    whisperPublicKey: pubKeyB58,
    bio: 'HyperTokens auto-delivery bot',
  };
  const tags = [
    { name: 'Content-Type', value: 'application/json' },
    { name: 'App-Name', value: 'Web4SNS' },
    { name: 'Type', value: 'Social-Profile' },
  ];
  await irys.upload(JSON.stringify(profile), { tags });
  process.env[cacheKey] = pubKeyB58;
  console.log('[bot] published w4ap-profile, pubkey =', pubKeyB58.slice(0, 12) + '...');
}

// ----- 查买家的 w4ap-profile 拿他的 X25519 whisper pubkey -----
async function resolveBuyerWhisperPk(buyerAddr) {
  const query = `query { transactions(owners: ["${buyerAddr}"], tags: [{ name: "App-Name", values: ["Web4SNS"] }, { name: "Type", values: ["Social-Profile"] }], first: 1, order: DESC) { edges { node { id } } } }`;
  const r = await fetch(CONFIG.graphql, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query }) });
  const j = await r.json();
  const node = j.data && j.data.transactions && j.data.transactions.edges && j.data.transactions.edges[0] && j.data.transactions.edges[0].node;
  if (!node) return null;
  const pRes = await fetch(`https://gateway.irys.xyz/${node.id}`);
  const profile = await pRes.json();
  if (!profile.whisperPublicKey) return null;
  return bs58.decode(profile.whisperPublicKey);
}

// ----- 上 Irys: 用 nacl.box 加密后用 Recipient-Hash tag 发私聊 -----
async function deliverToBuyer(irys, chatKeys, buyerAddr, listingRef, provider, modelId, apiKey, payTxHash) {
  const buyerX25519 = await resolveBuyerWhisperPk(buyerAddr);
  if (!buyerX25519) throw new Error('Buyer has no w4ap-profile / whisper key');

  const nonce = nacl.randomBytes(nacl.box.nonceLength);
  const payloadObj = {
    type: 'ht-delivery',
    listingRef,
    provider,
    modelId,
    apiKey,
    note: 'Your HyperTokens API key. Valid for this listing. 收到後請在 purchase panel 點 Refresh 確認 (or 用 _receive_deliveries.cjs 解密).',
    timestamp: Date.now(),
  };
  const msg = new Uint8Array(Buffer.from(JSON.stringify(payloadObj), 'utf8'));
  const box = nacl.box(msg, nonce, buyerX25519, chatKeys.secretKey);
  const full = Buffer.concat([Buffer.from(nonce), Buffer.from(box)]);
  const ciphertext = naclEncodeBase64(full);

  const recipientHash = crypto.createHash('sha256').update(buyerAddr.toLowerCase()).digest('hex');
  const tags = [
    { name: 'Content-Type', value: 'application/json' },
    { name: 'App-Name', value: CONFIG.appName },
    { name: 'Object-Type', value: 'ht-delivery' },
    { name: 'App-Version', value: CONFIG.appVersion },
    { name: 'Recipient-Hash', value: recipientHash },
    { name: 'Listing-Ref', value: listingRef },
    { name: 'Pay-Tx', value: payTxHash || '' },
  ];
  const receipt = await irys.upload(JSON.stringify({ type: 'ht-delivery', ciphertext, timestamp: Date.now(), listingRef }), { tags });
  return receipt.id;
}

// ----- ht-dm 私聊自动回复 (只回有真实 Paid 记录的地址, 防免费提问刷爆) -----
const _paidBuyers = new Set();       // handlePaid 里登记 (历史扫描 + live poll 都会喂)
const _dmSeen = new Set();           // 已处理的 dm tx id (内存; 重启由 _botStartTs 兜底)
const _botStartTs = Date.now();      // 重启不回启动前的历史消息

async function pollDms(irys, chatKeys, botAddr) {
  if (process.env.HT_DM_AUTOREPLY === '0') return;
  const rh = crypto.createHash('sha256').update(botAddr.toLowerCase()).digest('hex');
  const query = `query { transactions(tags: [{ name: "App-Name", values: ["HyperTokens"] }, { name: "Object-Type", values: ["ht-dm"] }, { name: "Recipient-Hash", values: ["${rh}"] }], first: 20, order: DESC) { edges { node { id address timestamp } } } }`;
  const r = await fetch(CONFIG.graphql, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query }) });
  const j = await r.json();
  const edges = (j.data && j.data.transactions && j.data.transactions.edges) || [];
  for (const e of edges) {
    const id = e.node.id;
    if (_dmSeen.has(id)) continue;
    _dmSeen.add(id);
    if ((e.node.timestamp || 0) < _botStartTs) continue;
    const sender = (e.node.address || '').toLowerCase();
    if (!sender) continue;
    if (!_paidBuyers.has(sender)) {
      console.log(`[bot] dm from ${sender.slice(0, 10)}... ignored (no Paid record)`);
      continue;
    }
    try {
      const senderPk = await resolveBuyerWhisperPk(sender);
      if (!senderPk) { console.log(`[bot] dm ${id.slice(0, 12)}...: sender has no profile, skip`); continue; }
      const body = await (await fetch(`${CONFIG.gateway}/${id}`)).json();
      if (!body.ciphertext) continue;
      const raw = naclDecodeBase64(body.ciphertext);
      const nonce = raw.slice(0, nacl.box.nonceLength);
      const boxed = raw.slice(nacl.box.nonceLength);
      const opened = nacl.box.open(boxed, nonce, senderPk, chatKeys.secretKey);
      if (!opened) { console.log(`[bot] dm ${id.slice(0, 12)}...: decrypt failed, skip`); continue; }
      let text = naclDecodeUtf8(opened);
      try { const p = JSON.parse(text); if (p && typeof p.text === 'string') text = p.text; } catch (x) { /* raw */ }
      console.log(`[bot] dm from ${sender.slice(0, 10)}...: "${text.slice(0, 80)}"`);

      // 自动回复 (同一信封协议; UI 私聊 tab 直接能看)
      const replyText = process.env.HT_DM_REPLY_TEXT ||
        '🤖 Auto-reply: message received. Your order (if any) is delivered encrypted — open My Credits and press Reveal. A human will follow up if needed.';
      const rNonce = nacl.randomBytes(nacl.box.nonceLength);
      const rMsg = new Uint8Array(Buffer.from(JSON.stringify({ text: replyText, ts: Date.now(), reply_to: id }), 'utf8'));
      const rBox = nacl.box(rMsg, rNonce, senderPk, chatKeys.secretKey);
      const rFull = Buffer.concat([Buffer.from(rNonce), Buffer.from(rBox)]);
      const senderHash = crypto.createHash('sha256').update(sender).digest('hex');
      const tags = [
        { name: 'Content-Type', value: 'application/json' },
        { name: 'App-Name', value: CONFIG.appName },
        { name: 'Object-Type', value: 'ht-dm' },
        { name: 'App-Version', value: CONFIG.appVersion },
        { name: 'Recipient-Hash', value: senderHash },
      ];
      const receipt = await irys.upload(JSON.stringify({ type: 'ht-dm', v: 1, ciphertext: naclEncodeBase64(rFull) }), { tags });
      console.log(`[bot] dm auto-reply → ${sender.slice(0, 10)}... (Irys ${receipt.id.slice(0, 12)}...)`);
    } catch (err) {
      console.warn(`[bot] dm ${id.slice(0, 12)}... handling failed:`, err.message);
    }
  }
}

// ----- 找 bot 自己挂的 listing, 按 idToListingRef(txId) 匹配事件 listingRef -----
async function findListingByRef(irysTxId, listingRefHex) {
  const query = `query { transactions(owners: ["${ENV.SELLER_ADDRESS}"], tags: [{ name: "HT-Object-Type", values: ["listing:sell"] }], first: 100, order: DESC) { edges { node { id tags { name value } } } } }`;
  const r = await fetch(CONFIG.graphql, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query }) });
  const j = await r.json();
  const edges = (j.data && j.data.transactions && j.data.transactions.edges) || [];
  for (const e of edges) {
    if (e.node.id !== irysTxId) continue;
    const tags = {};
    for (const t of (e.node.tags || [])) tags[t.name] = t.value;
    return { txId: e.node.id, tags };
  }
  return null;
}

// ----- 主流程: 处理一个 HyperPay.Paid event -----
async function handlePaid(hyperpay, irys, chatKeys, listingRef, buyer, amount, payTxHash) {
  // amount 已经是 wei (BNB wei 当 token==0; v1 只接 BNB)
  if (listingRef === '0x' + '0'.repeat(64)) {
    console.warn('[bot] Paid event with zero listingRef, skip');
    return;
  }
  console.log(`[bot] Paid listingRef=${listingRef.slice(0, 18)}... buyer=${buyer} amount=${ethers.formatEther(amount)} BNB`);
  _paidBuyers.add((buyer || '').toLowerCase()); // 私聊自动回复白名单 (付过款才回)

  // 1. 拿 bot 自己的所有 listing:sell 边缘, 在里面找 idToListingRef(txId) === listingRef
  // 复用 deliverToBuyer 不需要 match 一一. 我们自己 collect.
  const query = `query { transactions(owners: ["${ENV.SELLER_ADDRESS}"], tags: [{ name: "HT-Object-Type", values: ["listing:sell"] }], first: 100, order: DESC) { edges { node { id tags { name value } } } } }`;
  const r = await fetch(CONFIG.graphql, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query }) });
  const j = await r.json();
  const edges = (j.data && j.data.transactions && j.data.transactions.edges) || [];
  let listing = null;
  for (const e of edges) {
    const ref = idToListingRef(e.node.id);
    if (ref.toLowerCase() === listingRef.toLowerCase()) {
      const tags = {};
      for (const t of (e.node.tags || [])) tags[t.name] = t.value;
      listing = { txId: e.node.id, tags };
      break;
    }
  }
  if (!listing) {
    console.warn(`[bot] no listing for listingRef ${listingRef}, skip`);
    return;
  }

  // 2. 核验金额: amount (BNB wei) >= Price-BNB-Wei 折算的 Min-Buy-USD wei
  const minBuyUsd = Number(listing.tags['Min-Buy-USD'] || 0) / 1e6;
  const priceBnbWeiStr = listing.tags['Price-BNB-Wei'] || '0';
  const minBuyBnbWei = BigInt(priceBnbWeiStr) * BigInt(Math.max(1, Math.floor(minBuyUsd)));
  if (BigInt(amount.toString()) < minBuyBnbWei) {
    console.warn(`[bot] amount ${amount} < min ${minBuyBnbWei}, skip`);
    return;
  }

  // 3. 拿 key
  const poolSource = listing.tags['Pool-Source'] || 'local-file';
  const poolConfig = listing.tags['Pool-Config'] || ENV.POOL_FILE;
  const provider = listing.tags['Provider'] || '';
  const modelId = listing.tags['Model'] || '';
  const callQuotaUsd = Number(listing.tags['CallQuota'] || 0) / 1e6;

  let apiKey = null;
  let keyMeta = null;
  try {
    if (poolSource === 'local-file') {
      const k = popPoolKey();
      if (!k) throw new Error('local pool empty');
      apiKey = k.key;
      keyMeta = { id: k.id };
    } else if (poolSource === 'sub2api' || poolSource === 'custom') {
      apiKey = await fetchKeyFromRemote(poolSource, poolConfig, callQuotaUsd);
      if (!apiKey) throw new Error(`${poolSource} returned no key`);
      keyMeta = { source: poolSource, endpoint: poolConfig };
    } else if (poolSource === 'findagent') {
      const k = await fetchKeyFromFindagent(poolConfig, callQuotaUsd);
      apiKey = k.key;
      keyMeta = k.meta;
    } else if (poolSource === 'db') {
      const k = await popFromDb(poolConfig, listingRef);
      apiKey = k.key;
      keyMeta = k.meta;
    } else {
      console.warn(`[bot] poolSource=${poolSource}, no auto-delivery`);
      return;
    }
  } catch (e) {
    console.warn(`[bot] pool fetch failed for listingRef ${listingRef}: ${e.message}`);
    return;
  }

  // 4. 发私聊
  try {
    const whisperTxId = await deliverToBuyer(irys, chatKeys, buyer, listingRef, provider, modelId, apiKey, payTxHash);
    console.log(`[bot] ✓ Delivered listingRef ${listingRef.slice(0, 18)}... → ${buyer} | whisper ${whisperTxId} | key ${keyMeta.id || keyMeta.source || '?'} | payTx ${(payTxHash || '').slice(0, 14)}...`);
  } catch (e) {
    console.error(`[bot] ✗ whisper delivery failed for listingRef ${listingRef}: ${e.message}`);
  }
}

// ----- main -----
async function main() {
  if (!ENV.HYPERPAY) {
    console.error('Missing HT_HYPERPAY env (HyperPay contract address on BSC)');
    process.exit(1);
  }
  if (!ENV.SELLER_ADDRESS) {
    console.error('Missing HT_SELLER_ADDRESS env (bot filters Paid.maker to this address)');
    process.exit(1);
  }

  console.log('[bot] starting HyperTokens delivery bot (v0.8+ HyperPay)');
  console.log('[bot] HYPERPAY =', ENV.HYPERPAY);
  console.log('[bot] RPC      =', ENV.RPC);
  console.log('[bot] SELLER   =', ENV.SELLER_ADDRESS);
  console.log('[bot] POOL     =', ENV.POOL_FILE);

  const provider = new ethers.JsonRpcProvider(ENV.RPC);
  const wallet = new ethers.Wallet(ENV.BOT_KEY, provider);
  console.log('[bot] bot wallet =', wallet.address);

  const hyperpay = new ethers.Contract(ENV.HYPERPAY, HYPERPAY_ABI, provider);
  const chatKeys = deriveWhisperKey(ENV.BOT_KEY);

  const irys = new Irys({ url: CONFIG.gateway, token: CONFIG.token, key: ENV.BOT_KEY });
  console.log('[bot] Irys wallet =', await irys.address);

  await publishBotProfile(irys, chatKeys);

  // Paid event topic + seller 第二个 indexed topic 作 server-side filter
  const PaidTopic = '0x' + ethers.id('Paid(address,address,bytes32,address,uint256,uint256,uint256)').slice(2);
  const sellerTopic = '0x' + ENV.SELLER_ADDRESS.replace(/^0x/, '').toLowerCase().padStart(64, '0');
  console.log('[bot] Paid topic   =', PaidTopic);
  console.log('[bot] seller topic =', sellerTopic);

  // historical catch-up
  const head = await provider.getBlockNumber();
  // 上限 5000 (~2h): 防止误配超大窗口打爆 RPC; 50 块/请求 + 150ms 间隔, 5000 块约 30s 扫完
  const HIST_WINDOW = Math.min(ENV.FROM_BLOCK, 5000);
  const fromBlock = Math.max(0, head - HIST_WINDOW);
  console.log(`[bot] scanning historical Paid events from block ${fromBlock} to ${head} (${HIST_WINDOW} blocks back)...`);
  const seenListingRefs = new Set();
  try {
    let cursor = fromBlock;
    let total = 0;
    while (cursor <= head) {
      const end = Math.min(cursor + 49, head);
      const hexRange = await provider.send('eth_getLogs', [{
        address: ENV.HYPERPAY,
        fromBlock: '0x' + cursor.toString(16),
        toBlock: '0x' + end.toString(16),
        topics: [PaidTopic, null, sellerTopic],
      }]);
      for (const log of (hexRange || [])) {
        const parsed = hyperpay.interface.parseLog(log);
        if (!parsed || parsed.name !== 'Paid') continue;
        const listingRef = parsed.args.listingRef;
        if (seenListingRefs.has(listingRef)) continue;
        seenListingRefs.add(listingRef);
        total++;
        await handlePaid(hyperpay, irys, chatKeys, listingRef, parsed.args.buyer, parsed.args.amount, log.transactionHash);
      }
      cursor = end + 1;
      if (cursor <= head) await new Promise(r => setTimeout(r, 150));
    }
    console.log(`[bot] found ${total} historical events`);
  } catch (e) {
    console.warn('[bot] historical scan failed (continuing to live):', e.message);
  }

  // live polling
  console.log('[bot] polling for new Paid events every 15s (50-block windows)...');
  let pollFromBlock = head + 1; // 启动瞬间发生的支付, 避免回扫 [head-HIST_WINDOW, head] 漏过
  const POLL_INTERVAL = 15000;
  let backoff = ENV.BACKOFF_MS;
  const setIntervalHandle = setInterval(async () => {
    try {
      const latest = await provider.getBlockNumber();
      if (latest < pollFromBlock) { pollFromBlock = latest; return; }
      const toBlock = latest;
      if (toBlock <= pollFromBlock) return;
      let cursor = pollFromBlock + 1;
      let polledEvents = 0;
      while (cursor <= toBlock) {
        const end = Math.min(cursor + 49, toBlock);
        const hexRange = await provider.send('eth_getLogs', [{
          address: ENV.HYPERPAY,
          fromBlock: '0x' + cursor.toString(16),
          toBlock: '0x' + end.toString(16),
          topics: [PaidTopic, null, sellerTopic],
        }]);
        backoff = ENV.BACKOFF_MS;
        for (const log of (hexRange || [])) {
          const parsed = hyperpay.interface.parseLog(log);
          if (!parsed || parsed.name !== 'Paid') continue;
          const listingRef = parsed.args.listingRef;
          if (seenListingRefs.has(listingRef)) continue;
          seenListingRefs.add(listingRef);
          polledEvents++;
          await handlePaid(hyperpay, irys, chatKeys, listingRef, parsed.args.buyer, parsed.args.amount, log.transactionHash);
        }
        cursor = end + 1;
      }
      pollFromBlock = toBlock;
      console.log(`[bot] poll: ${toBlock} (scanned ${toBlock - pollFromBlock} blocks, found ${polledEvents} new)`);
    } catch (e) {
      const msg = (e && e.message) || String(e);
      const isRateLimit = /rate limit|429|too many requests|temporary internal error|400|Internal Server/i.test(msg);
      if (isRateLimit) {
        console.warn(`[bot] poll rate-limited/err, backing off ${backoff}ms: ${msg.slice(0, 80)}`);
        await new Promise(r => setTimeout(r, backoff));
        backoff = Math.min(ENV.BACKOFF_MAX_MS, backoff * 2);
      } else {
        console.warn('[bot] poll error:', msg);
      }
    }
  }, POLL_INTERVAL);

  // ht-dm 私聊自动回复轮询 (30s) — 白名单 = _paidBuyers, HT_DM_AUTOREPLY=0 可关
  console.log('[bot] dm auto-reply ' + (process.env.HT_DM_AUTOREPLY === '0' ? 'disabled' : 'enabled (paid buyers only, every 30s)'));
  const dmIntervalHandle = setInterval(
    () => pollDms(irys, chatKeys, wallet.address).catch(e => console.warn('[bot] dm poll error:', e.message)),
    30000);
  process.on('SIGINT', () => { clearInterval(setIntervalHandle); clearInterval(dmIntervalHandle); process.exit(0); });
  process.on('SIGTERM', () => { clearInterval(setIntervalHandle); clearInterval(dmIntervalHandle); process.exit(0); });
}

main().catch(e => { console.error('[bot] fatal:', e); process.exit(1); });