// receive_deliveries.cjs
// HyperTokens buyer-side CLI (AMMA): 给定买家钱包私钥 → 派生 whisper keypair → 按
// Recipient-Hash 查 Irys 上自己收到的 ht-delivery 消息 → 用 Irys tx owner (maker)
// 的 Web4SNS profile 拿发送方 pubkey → nacl.box.open 解密 → 打印 apiKey.
//
// 跟 delivery_bot.cjs 的加密/上传是同一个协议, 是 bot 的对称脚本. 在 AMMA 里
// 把它视作 verify 子命令: 让 AMMA 自带"以买家身份取货"的工具, 验证上架链路完整.
//
// 用法:
//   HT_BUYER_KEY=0x<buyer 钱包私钥> node scripts/receive_deliveries.cjs
//   HT_BUYER_KEY=... node scripts/receive_deliveries.cjs --limit=200
//   HT_BUYER_KEY=... node scripts/receive_deliveries.cjs --listing-ref=0x<32bytes>

require('inquirer'); // 同 bot 一样避免 @irys/sdk 的 I/O 卡死
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env'), override: false });
const { ethers } = require('ethers');
const nacl = require('tweetnacl');
const bs58 = require('bs58');
const crypto = require('crypto');
// 用 global fetch (node 18+) — 替代 node-fetch v2

const CONFIG = {
    appName: 'HyperTokens',
    gateway: 'https://uploader.irys.xyz',
    graphql: 'https://uploader.irys.xyz/graphql',
};

function parseArgs() {
    const args = process.argv.slice(2);
    const config = { limit: 50, listingRef: null };
    for (const a of args) {
        if (a.startsWith('--limit=')) config.limit = parseInt(a.split('=')[1], 10) || 50;
        if (a.startsWith('--listing-ref=')) config.listingRef = a.split('=')[1];
    }
    return config;
}

// 买家 whisper key 有两种来源, 都试:
// 1. sha256(私钥)  — bot 自己 / roundtrip 测试用的派生 (bot deriveWhisperKey 同款)
// 2. sha256(personal_sign('OpenCoral Whisper Key Registration')) — UI enableWhisper /
//    OpenCoral PostBar publishMyKey 的派生. ECDSA 签名是确定性的 (RFC6979),
//    同一把私钥离线重签能得到跟当时 MetaMask 一模一样的 65 字节签名.
async function deriveWhisperCandidates(privKey, wallet) {
    const out = [];
    const seed1 = crypto.createHash('sha256').update(privKey).digest();
    out.push({ how: 'sha256(privKey)', keys: nacl.box.keyPair.fromSecretKey(new Uint8Array(seed1)) });
    const sig = await wallet.signMessage('OpenCoral Whisper Key Registration');
    const sigBytes = Buffer.from(sig.slice(2), 'hex'); // 65 bytes r||s||v
    const seed2 = crypto.createHash('sha256').update(sigBytes).digest();
    out.push({ how: 'sha256(personal_sign)', keys: nacl.box.keyPair.fromSecretKey(new Uint8Array(seed2)) });
    return out;
}

async function main() {
    const config = parseArgs();
    const privKey = process.env.HT_BUYER_KEY;
    if (!privKey) {
        console.error('Missing HT_BUYER_KEY env (buyer wallet private key)');
        process.exit(1);
    }

    const wallet = new ethers.Wallet(privKey);
    const buyer = wallet.address.toLowerCase();
    console.log('[recv] buyer address =', buyer);
    const candidates = await deriveWhisperCandidates(privKey, wallet);
    for (const c of candidates) {
        console.log(`[recv] candidate whisper pubkey (${c.how}) = ${bs58.encode(c.keys.publicKey).slice(0, 14)}...`);
    }
    // 对照买家自己链上 profile, 标出哪种派生是 bot 实际加密的目标
    try {
        const mq = `query { transactions(owners: ["${buyer}"], tags: [{ name: "App-Name", values: ["Web4SNS"] }, { name: "Type", values: ["Social-Profile"] }], first: 1, order: DESC) { edges { node { id } } } }`;
        const mr = await fetch(CONFIG.graphql, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: mq }) });
        const mj = await mr.json();
        const mn = mj.data && mj.data.transactions && mj.data.transactions.edges && mj.data.transactions.edges[0] && mj.data.transactions.edges[0].node;
        if (mn) {
            const pf = await (await fetch(`${CONFIG.gateway}/${mn.id}`)).json();
            const onchain = pf.whisperPublicKey || '';
            const hit = candidates.find(c => bs58.encode(c.keys.publicKey) === onchain);
            console.log(`[recv] on-chain profile pubkey = ${onchain.slice(0, 14)}... ${hit ? '→ 匹配 ' + hit.how : '→ ⚠ 两种派生都不匹配, 解密可能失败'}`);
        }
    } catch (e) { /* profile 对照只是诊断, 失败不阻塞 */ }

    // Recipient-Hash = sha256(buyerAddress) hex
    const recipientHash = crypto.createHash('sha256').update(buyer).digest('hex');
    console.log('[recv] recipient hash =', recipientHash.slice(0, 16) + '...');

    // 查 Irys GraphQL: 买家收到的 ht-delivery 消息
    const tagsFilter = [
        { name: 'App-Name', values: [CONFIG.appName] },
        { name: 'Object-Type', values: ['ht-delivery'] },
        { name: 'Recipient-Hash', values: [recipientHash] },
    ];
    if (config.listingRef) tagsFilter.push({ name: 'Listing-Ref', values: [config.listingRef] });

    const query = `query { transactions(tags: ${JSON.stringify(tagsFilter).replace(/"name"/g, 'name').replace(/"values"/g, 'values')}, first: ${config.limit}, order: DESC) { edges { node { id address tags { name value } } } } }`;
    console.log('[recv] query =', query);
    const r = await fetch(CONFIG.graphql, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query }) });
    const j = await r.json();
    const edges = (j.data && j.data.transactions && j.data.transactions.edges) || [];
    console.log(`[recv] found ${edges.length} delivery message(s)\n`);

    if (!edges.length) return;

    // 缓存 sender pubkey (一个 maker 多次发货不要每次 GraphQL)
    const senderPkCache = new Map();
    let decrypted = 0, failed = 0;

    for (const e of edges) {
        const tags = {};
        for (const t of (e.node.tags || [])) tags[t.name] = t.value;
        const listingRef = tags['Listing-Ref'] || '?';
        const payTx = tags['Pay-Tx'] || '?';
        const sender = e.node.address;

        // 拿发送方 (maker) 的 Web4SNS profile
        let sellerPk = senderPkCache.get(sender);
        if (!sellerPk) {
            try {
                const pq = `query { transactions(owners: ["${sender}"], tags: [{ name: "App-Name", values: ["Web4SNS"] }, { name: "Type", values: ["Social-Profile"] }], first: 1, order: DESC) { edges { node { id } } } }`;
                const pr = await fetch(CONFIG.graphql, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: pq }) });
                const pj = await pr.json();
                const pn = pj.data && pj.data.transactions && pj.data.transactions.edges && pj.data.transactions.edges[0] && pj.data.transactions.edges[0].node;
                if (!pn) {
                    console.log(`[recv] ✗ Irys ${e.node.id.slice(0, 14)}... from ${sender.slice(0, 10)}...: seller has no Web4SNS profile`);
                    failed++;
                    continue;
                }
                const pfRes = await fetch(`https://gateway.irys.xyz/${pn.id}`);
                const profile = await pfRes.json();
                if (!profile.whisperPublicKey) {
                    console.log(`[recv] ✗ Irys ${e.node.id.slice(0, 14)}... from ${sender.slice(0, 10)}...: profile has no whisperPublicKey`);
                    failed++;
                    continue;
                }
                sellerPk = bs58.decode(profile.whisperPublicKey);
                senderPkCache.set(sender, sellerPk);
            } catch (err) {
                console.log(`[recv] ✗ Irys ${e.node.id.slice(0, 14)}...: profile lookup failed: ${err.message}`);
                failed++;
                continue;
            }
        }

        // 拉消息内容 + 解密
        try {
            const dataRes = await fetch(`https://gateway.irys.xyz/${e.node.id}`);
            const env = await dataRes.json();
            if (!env.ciphertext) {
                console.log(`[recv] ✗ Irys ${e.node.id.slice(0, 14)}...: no ciphertext`);
                failed++;
                continue;
            }
            const raw = Buffer.from(env.ciphertext, 'base64');
            const nonce = raw.slice(0, nacl.box.nonceLength);
            const box = raw.slice(nacl.box.nonceLength);
            let decryptedMsg = null, usedHow = null;
            for (const c of candidates) {
                decryptedMsg = nacl.box.open(box, nonce, sellerPk, c.keys.secretKey);
                if (decryptedMsg) { usedHow = c.how; break; }
            }
            if (!decryptedMsg) {
                console.log(`[recv] ✗ Irys ${e.node.id.slice(0, 14)}...: nacl.box.open returned null with all key derivations (wrong key / corrupt)`);
                failed++;
                continue;
            }
            const payload = JSON.parse(Buffer.from(decryptedMsg).toString('utf8'));
            console.log(`[recv] ✓ Irys ${e.node.id.slice(0, 14)}... (key: ${usedHow})`);
            console.log(`       listingRef : ${listingRef}`);
            console.log(`       payTx      : ${payTx}`);
            console.log(`       seller     : ${sender}`);
            console.log(`       provider   : ${payload.provider || '?'}`);
            console.log(`       model      : ${payload.modelId || '?'}`);
            console.log(`       apiKey     : ${payload.apiKey || '(empty)'}`);
            console.log(`       timestamp  : ${payload.timestamp ? new Date(payload.timestamp).toISOString() : '?'}`);
            console.log('');
            decrypted++;
        } catch (err) {
            console.log(`[recv] ✗ Irys ${e.node.id.slice(0, 14)}...: decrypt failed: ${err.message}`);
            failed++;
        }
    }

    console.log(`\n[recv] summary: decrypted=${decrypted}, failed=${failed}`);
}

main().catch(e => { console.error('[recv] fatal:', e); process.exit(1); });
