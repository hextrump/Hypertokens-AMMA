// seed_keys.cjs
// One-shot: pre-paid findagent sub-key inventory seed.
//  - login findagent
//  - resolve groups for anthropic / openai
//  - create N keys per platform (default 10/10, quota=10 USD, days=30)
//  - append each key to db/keys.jsonl (gitignored)
//
// Idempotent: if db already has >= --count per platform, skip creation.
// stdout NEVER prints full sk- — only masked (first 6 + last 4).
//
// Usage:
//   node scripts/seed_keys.cjs                       # defaults: 10/10, quota=10, days=30
//   node scripts/seed_keys.cjs --count=20            # 20/20
//   node scripts/seed_keys.cjs --platforms=anthropic # just claude
//   node scripts/seed_keys.cjs --quota=5 --days=7
//   node scripts/seed_keys.cjs --verbose             # print key id + masked key to stdout
//
// Exit codes: 0 = all good, 2 = partial (some created), 3 = auth/network failure.

const fs = require('fs');
const path = require('path');

// ----- arg parse -----
function parseArgs(argv) {
  const out = { count: 10, quota: 10, days: 30, platforms: ['anthropic', 'openai'], verbose: false, claudeGroup: null, gptGroup: null };
  for (const a of argv) {
    if (a === '--verbose') out.verbose = true;
    else if (a.startsWith('--count=')) out.count = parseInt(a.split('=')[1], 10) || 10;
    else if (a.startsWith('--quota=')) out.quota = parseFloat(a.split('=')[1]) || 10;
    else if (a.startsWith('--days=')) out.days = parseInt(a.split('=')[1], 10) || 30;
    else if (a.startsWith('--platforms=')) out.platforms = a.split('=')[1].split(',').map(s => s.trim()).filter(Boolean);
    else if (a.startsWith('--claude-group=')) out.claudeGroup = parseInt(a.split('=')[1], 10);
    else if (a.startsWith('--gpt-group=')) out.gptGroup = parseInt(a.split('=')[1], 10);
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node scripts/seed_keys.cjs [--count=10] [--quota=10] [--days=30] [--platforms=anthropic,openai] [--claude-group=12] [--gpt-group=2] [--verbose]');
      process.exit(0);
    }
  }
  return out;
}

// ----- .env parser (CommonJS port of tui's parseEnvFile) -----
// Supports BOTH formats:
//   1. Standard:   FINDAGENT_BASE_URL=... \n FINDAGENT_EMAIL=... \n FINDAGENT_PASSWORD=...
//   2. Legacy 5-line: comment / warning / ip / baseUrl / email / password
function parseEnvFile(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  const text = fs.readFileSync(filePath, 'utf8');
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  for (const line of lines) {
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!m) continue;
    out[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
  if (!out.FINDAGENT_EMAIL || !out.FINDAGENT_PASSWORD) {
    const email = lines.find(l => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(l));
    const password = email ? lines[lines.indexOf(email) + 1] : '';
    if (email && password) {
      out.FINDAGENT_EMAIL = email;
      out.FINDAGENT_PASSWORD = password;
    }
  }
  return out;
}

// ----- count existing inventory by platform -----
function countInventory(jsonlPath) {
  const counts = {};
  if (!fs.existsSync(jsonlPath)) return counts;
  const text = fs.readFileSync(jsonlPath, 'utf8');
  for (const line of text.split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue;
    try {
      const obj = JSON.parse(line);
      const p = obj.platform;
      counts[p] = (counts[p] || 0) + 1;
    } catch { /* skip malformed */ }
  }
  return counts;
}

// ----- write line atomically (append + ensure trailing newline) -----
function appendLine(jsonlPath, obj, writeHeader) {
  if (writeHeader && !fs.existsSync(jsonlPath)) {
    fs.writeFileSync(jsonlPath, '# keys.jsonl — findagent vending-bot inventory, one JSON per line. gitignored.\n');
  }
  fs.appendFileSync(jsonlPath, JSON.stringify(obj) + '\n');
}

// ----- main -----
async function main() {
  const args = parseArgs(process.argv.slice(2));
  const skillDir = path.resolve(__dirname, '..');
  const envPath = process.env.AMMA_ENV || path.resolve(skillDir, '.env');
  const dbDir = path.resolve(skillDir, 'db');
  const dbPath = path.join(dbDir, 'keys.jsonl');

  console.log('[seed] skill dir:', skillDir);
  console.log('[seed] env path:', envPath);
  console.log('[seed] db path:', dbPath);

  if (!fs.existsSync(envPath)) {
    console.error('[seed] FATAL: .env not found at', envPath);
    process.exit(3);
  }
  const fileEnv = parseEnvFile(envPath);
  const apiConfig = {
    baseUrl: process.env.FINDAGENT_BASE_URL || fileEnv.FINDAGENT_BASE_URL || 'https://api.findagent.lol',
    email: process.env.FINDAGENT_EMAIL || fileEnv.FINDAGENT_EMAIL,
    password: process.env.FINDAGENT_PASSWORD || fileEnv.FINDAGENT_PASSWORD,
    envPath,
  };
  if (!apiConfig.email || !apiConfig.password) {
    console.error('[seed] FATAL: .env 缺 FINDAGENT_EMAIL / FINDAGENT_PASSWORD');
    process.exit(3);
  }
  console.log('[seed] base url:', apiConfig.baseUrl);
  console.log('[seed] email   :', apiConfig.email);
  console.log('[seed] target  :', args.count + '/' + args.platforms.join('+'), '× quota=$' + args.quota + ' × days=' + args.days);

  // load findagent-api (sibling of this script in AMMA)
  const apiModPath = path.resolve(__dirname, 'findagent-api.cjs');
  if (!fs.existsSync(apiModPath)) {
    console.error('[seed] FATAL: findagent-api.cjs not found at', apiModPath);
    process.exit(3);
  }
  const api = await import('file://' + apiModPath);

  // login
  let session;
  try {
    session = await api.login(apiConfig);
  } catch (e) {
    console.error('[seed] FATAL: login failed:', e.message);
    process.exit(3);
  }
  console.log('[seed] login ok, user.id =', session.user && session.user.id);

  // groups
  const groups = await api.listGroups(session, apiConfig);
  if (!Array.isArray(groups)) {
    console.error('[seed] FATAL: groups response is not array');
    process.exit(3);
  }
  console.log('[seed] groups available:', groups.filter(g => g.status === 'active').map(g => `${g.id}=${g.platform}/${g.name}`).join(', '));

  // resolve per-platform group ids
  const platformToGroup = {};
  for (const platform of args.platforms) {
    let gid = null;
    if (platform === 'anthropic' && args.claudeGroup) gid = args.claudeGroup;
    else if (platform === 'openai' && args.gptGroup) gid = args.gptGroup;
    else {
      const match = groups.find(g => g.platform === platform && g.status === 'active');
      if (match) gid = match.id;
    }
    if (!gid) {
      console.error(`[seed] FATAL: no active group found for platform=${platform} (use --claude-group / --gpt-group to override)`);
      process.exit(3);
    }
    platformToGroup[platform] = gid;
  }
  console.log('[seed] platform → group id map:', platformToGroup);

  // mkdir db
  fs.mkdirSync(dbDir, { recursive: true });

  // check existing inventory
  const existing = countInventory(dbPath);
  console.log('[seed] existing inventory per platform:', existing);

  // create loop
  let writeHeader = !fs.existsSync(dbPath);
  let totalCreated = 0;
  let totalSkipped = 0;
  let totalTarget = 0;

  for (const platform of args.platforms) {
    const gid = platformToGroup[platform];
    const have = existing[platform] || 0;
    const need = Math.max(0, args.count - have);
    totalTarget += args.count;
    if (need === 0) {
      console.log(`[seed] ${platform}: have ${have}/${args.count} — full, skip`);
      totalSkipped += args.count;
      continue;
    }
    console.log(`[seed] ${platform}: have ${have}, creating ${need} keys...`);
    const isoBase = new Date().toISOString().replace(/[:.]/g, '-');
    for (let i = 1; i <= need; i++) {
      const seq = String(have + i).padStart(2, '0');
      const name = `vm-seed-${platform}-${isoBase}-${seq}`;
      let k;
      try {
        k = await api.createKey({ groupId: gid, quota: args.quota, days: args.days, name }, session, apiConfig);
      } catch (e) {
        console.error(`[seed] ${platform} #${seq} createKey failed: ${e.message}`);
        console.error(`[seed] wrote ${totalCreated}/${totalTarget}, re-run to continue`);
        process.exit(2);
      }
      if (!k || !k.key) {
        console.error(`[seed] ${platform} #${seq} createKey returned no key field`);
        process.exit(2);
      }
      const expiresAt = k.expires_at || new Date(Date.now() + args.days * 86400 * 1000).toISOString();
      const record = {
        id: k.id,
        name: k.name || name,
        platform,
        group_id: gid,
        group_name: (groups.find(g => g.id === gid) || {}).name || '',
        quota: args.quota,
        quota_used: 0,
        expires_at: expiresAt,
        key: k.key,
        status: k.status || 'active',
        created_at: new Date().toISOString(),
        used_at: null,
        used_for_listing_ref: null,
        notes: null,
      };
      appendLine(dbPath, record, writeHeader);
      writeHeader = false;
      totalCreated++;
      if (args.verbose) {
        console.log(`[seed] + ${platform} #${seq}: id=${k.id} name=${name} key=${api.maskKey(k.key)}`);
      } else {
        process.stdout.write('.');
      }
    }
    if (!args.verbose) process.stdout.write(' ');
  }

  if (!args.verbose) console.log();
  console.log(`[seed] done. created=${totalCreated}, skipped=${totalSkipped}, target=${totalTarget}.`);
  console.log(`[seed] db: ${dbPath}`);
  if (totalCreated < totalTarget - totalSkipped) {
    process.exit(2);
  }
}

main().catch(e => { console.error('[seed] fatal:', e.stack || e.message || String(e)); process.exit(3); });