// publish_listing.cjs
// Maker 上架 HyperTokens listing —— 不走 widget UI, 直接用 maker 钱包私钥
// (skill 里的 .env.agent) 调 @irys/sdk 上传一条带 web4protocol 标签的 Irys 消息.
//
// 跟 widget 61_sell_offer_modal 发的 schema 完全一致 (hypertokens.listing.v4).
//
// 用法:
//   PRIVATE_KEY=$(cat .env.agent | cut -d= -f2) \
//   HT_LISTING_PLATFORM=anthropic HT_LISTING_QUOTA_BNB=0.0001 \
//     node scripts/publish_listing.cjs
//
// 默认: anthropic, 0.0001 BNB/份, 30 天有效期, 1 BNB 总额度, 池 db+anthropic.

// 不 require('inquirer') 直接调 SDK — 仅当 bot 后续 delivery_bot.cjs 同进程跑时才需要那个 hack.
// 一次性 publish 脚本自己执行一次, SDK 自身会走完整路径.
const path = require('path');
const fs = require('fs');

const dotenv = require('dotenv');
dotenv.config({ path: path.resolve(__dirname, '..', '.env') });
dotenv.config({ path: path.resolve(__dirname, '..', '.env.agent') });

// 直接 require SDK: node_modules 装到 AMMA 仓库根目录
const IrysSdk = require('@irys/sdk');
const Irys = IrysSdk.default || IrysSdk;
const { Wallet } = require('ethers');

function parseArgs() {
  const a = {};
  for (const x of process.argv.slice(2)) {
    if (x.startsWith('--')) {
      const [k, v] = x.slice(2).split('=');
      a[k] = v;
    }
  }
  return a;
}

(async () => {
  const args = parseArgs();
  // 1) 加载 maker 私钥
  const privKey = process.env.PRIVATE_KEY;
  if (!privKey) throw new Error('No PRIVATE_KEY in env. Set it in .env.agent or as PRIVATE_KEY env var.');
  const wallet = new Wallet(privKey);
  console.log('[list] maker address:', wallet.address);

  // 2) 加载 HyperPay 地址 (vendor 进 AMMA: config/deployments.bscTestnet.json)
  const depPath = process.env.AMMA_DEPLOYMENTS || path.resolve(__dirname, '..', 'config', 'deployments.bscTestnet.json');
  if (!fs.existsSync(depPath)) throw new Error(`deployments file not found at ${depPath}`);
  const dep = JSON.parse(fs.readFileSync(depPath, 'utf8'));
  const hyperpay = dep.addresses?.HYPERPAY;
  if (!hyperpay) throw new Error('HYPERPAY not deployed yet');
  console.log('[list] HyperPay:', hyperpay);

  // 3) 配置
  const platform = args.platform || 'anthropic';
  const groupName = platform === 'openai' ? 'gpt-4o' : 'claude-sonnet-4-20250514';
  const marketId = `${platform === 'openai' ? 'openai' : 'anthropic'}:${groupName}`;
  const priceBnbWei = args['price-bnb-wei'] || '100000000000000'; // 0.0001 BNB/份
  const callQuotaWei = args['call-quota-wei'] || '1000000000000000000'; // 1 BNB 总配额
  const deadline = args.deadline || Math.floor(Date.now() / 1000) + 30 * 86400;
  const minBuyWei = args['min-buy-wei'] || '100000000000000'; // 0.0001 BNB
  const namePrefix = args['name-prefix'] || 'vm-publish';
  const iso = new Date().toISOString().replace(/[:.]/g, '-');

  const body = {
    schema: 'hypertokens.listing.v4',
    type: 'listing:sell',
    version: '0.9.0',
    seller: wallet.address,
    provider: platform === 'openai' ? 'openai' : 'anthropic',
    model: groupName,
    marketId,
    sourceType: 'one-api',
    pricePerCredit: 1.0, // USD per $1 credit
    priceBnbWei,
    amountUsd: 10,
    minBuy: 1,
    deadline,
    callQuota: callQuotaWei,
    poolSource: 'db',                  // ★ 走 db 库存
    poolConfig: `platform=${platform}`,
    namePrefix,
    createdAt: new Date().toISOString(),
  };

  const tags = [
    { name: 'App-Name', value: 'HyperTokens' },
    { name: 'HT-Object-Type', value: 'listing:sell' },
    { name: 'Protocol-Version', value: '0.9.0' },
    { name: 'Provider', value: body.provider },
    { name: 'Model', value: body.model },
    { name: 'Cell-R1', value: marketId },
    { name: 'Currency', value: 'BNB' },
    { name: 'Side', value: 'ASK' },
    { name: 'PricePerMTok', value: String(Math.round(body.pricePerCredit * 1e6)) },
    { name: 'Price-BNB-Wei', value: priceBnbWei },
    { name: 'CallQuota', value: callQuotaWei },
    { name: 'Seller', value: wallet.address },
    { name: 'Source-Type', value: body.sourceType },
    { name: 'Pool-Source', value: 'db' },
    { name: 'Pool-Config', value: `platform=${platform}` },
    { name: 'Min-Buy-USD', value: String(Math.round(body.minBuy * 1e6)) },
    { name: 'Name-Prefix', value: namePrefix },
    { name: 'Deadline', value: String(deadline) },
    { name: 'HyperPay-Address', value: hyperpay }, // 方便 buyer 端知道该 pay 哪个合约
  ];

  // 4) 上传 (Irys 走 mainnet BNB gas, bundler = uploader.irys.xyz)
  // maker 钱包在 BSC mainnet 上要有少量 BNB 才能 funding — deployer 已资助 0.005 BNB
  const irysRpc = process.env.HT_IRYS_RPC || 'https://bsc-dataseed.binance.org/';
  const irys = new Irys({
    url: 'https://uploader.irys.xyz',
    token: 'bnb',
    key: privKey,
    config: { providerUrl: irysRpc },
  });
  console.log('[list] irys providerUrl:', irysRpc);
  const bal = await irys.getBalance();
  console.log('[list] irys balance:', irys.utils.fromAtomic(bal), 'BNB');
  if (irys.utils.fromAtomic(bal) < 0.0005) {
    console.log('[list] funding irys account with 0.0005 BNB...');
    await irys.fund(irys.utils.toAtomic(0.0005));
    console.log('[list] funded, new balance:', irys.utils.fromAtomic(await irys.getBalance()), 'BNB');
  }

  const receipt = await irys.upload(JSON.stringify(body), { tags });
  console.log('[list] ✓ uploaded Irys tx id:', receipt.id);
  console.log('[list] gateway:', `https://gateway.irys.xyz/${receipt.id}`);
  console.log('[list] HyperPay.pay() listingRef:', '0x' + Buffer.from(bs58_decode(receipt.id)).toString('hex'));

  // 把 listingRef + Irys tx id 输出到 stdout, 也写一份 LISTING.txt 方便 buyer / bot 读
  const outPath = path.resolve(__dirname, '..', 'db', 'LISTING.txt');
  fs.writeFileSync(outPath,
`# Latest HyperTokens listing for maker ${wallet.address}
Irys tx id       : ${receipt.id}
Gateway URL      : https://gateway.irys.xyz/${receipt.id}
listingRef       : 0x${Buffer.from(bs58_decode(receipt.id)).toString('hex')}
market           : ${marketId}
price per $1 USD : ${body.pricePerCredit} (locked at ${irys.utils.fromAtomic(BigInt(priceBnbWei))} BNB)
total quota      : ${irys.utils.fromAtomic(BigInt(callQuotaWei))} BNB
min buy          : ${irys.utils.fromAtomic(BigInt(minBuyWei))} BNB
deadline         : ${new Date(deadline * 1000).toISOString()}
Pool-Source      : db
Pool-Config      : platform=${platform}
HyperPay contract: ${hyperpay}
`);
  console.log('[list] saved to', outPath);
})().catch(e => { console.error('[list] fatal:', e.stack || e.message || e); process.exit(1); });

function bs58_decode(s) {
  // 不依赖第三方 bs58, 自己写 (Irys tx id 是 base58, 字母表 '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz')
  const ALPH = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  if (typeof s !== 'string') throw new Error('bs58_decode: not string');
  const bytes = [0];
  for (const ch of s) {
    const idx = ALPH.indexOf(ch);
    if (idx < 0) throw new Error('bs58_decode: bad char ' + ch);
    let carry = idx;
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  // leading '1' (zero bytes)
  for (const ch of s) {
    if (ch === '1') bytes.push(0);
    else break;
  }
  return Buffer.from(bytes.reverse());
}