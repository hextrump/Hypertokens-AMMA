# Vending-Bot Key Inventory (`db/`)

`keys.jsonl` 是 HyperTokens vending-bot 的 findagent sub-key 库存——一份 JSONL 文件，每行一个 key 对象。脚本 `scripts/seed_keys.cjs` 负责创建和追加，agent 程序化读/写也走这个文件。

**机密**：每个 key 的完整 sk- 字段（`key`）是机密——只能由 nacl.box 加密后的交付路径读取。**不要 commit 这个文件**（`db/.gitignore` 已 ignore），**不要 echo 完整 sk- 到 stdout**（除非显式 `jq 'select(...) | .key'` 这种人工查询）。

## Schema (one JSON per line)

```json
{
  "id": 53,                          // findagent key id (PK)
  "name": "vm-seed-claude-2026-07-02T19-50-12Z-01",
  "platform": "anthropic",            // anthropic | openai | ...
  "group_id": 12,                     // findagent group id
  "group_name": "claude pro 满血",
  "quota": 10.0,                      // USD, 预付总额
  "quota_used": 0.0,                  // 当前已消费 (findagent 后台统计)
  "expires_at": "2026-08-01T19:50:12Z",
  "key": "sk-ant-...",                // 完整 sk-, 机密
  "status": "active",                 // active | disabled | expired
  "created_at": "2026-07-02T19:50:12Z",
  "used_at": null,                    // 卖家把它交付给买家那一刻填上
  "used_for_listing_ref": null,       // 哪个挂单 (bytes32)
  "notes": null                       // 自由备注
}
```

## 查询示例

```bash
# 列出所有 anthropic active 的 key 名字
cat db/keys.jsonl | jq -r 'select(.platform == "anthropic" and .status == "active") | .name'

# 统计各 platform 的 active 数量
cat db/keys.jsonl | jq -s 'group_by(.platform) | map({(.[0].platform): length}) | add'

# 7 天内到期的 key
cat db/keys.jsonl | jq 'select(.expires_at < (now | strftime("%Y-%m-%dT%H:%M:%SZ")) and .status == "active") | {id, name, expires_at}'

# 找出未使用的 (供 bot pop)
cat db/keys.jsonl | jq 'select(.used_at == null and .status == "active") | {id, platform, expires_at}'
```

## Agent 操作模板 (CommonJS)

```js
const fs = require('fs');
const path = require('path');
const dbPath = path.join(__dirname, '..', 'db', 'keys.jsonl');

// 读所有行
function readAll() {
  return fs.readFileSync(dbPath, 'utf8')
    .split('\n')
    .filter(l => l.trim() && !l.startsWith('#'))
    .map(l => JSON.parse(l));
}

// pop 一把可用 (返回 record + 写入 used 字段 + 重写文件)
function popAvailable(platform) {
  const lines = readAll();
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].platform === platform && !lines[i].used_at && lines[i].status === 'active') {
      lines[i].used_at = new Date().toISOString();
      // caller fills used_for_listing_ref separately
      const out = fs.createWriteStream(dbPath);
      out.write('# keys.jsonl — findagent vending-bot inventory, one JSON per line. gitignored.\n');
      for (const l of lines) out.write(JSON.stringify(l) + '\n');
      out.end();
      return lines[i];
    }
  }
  return null;
}
```

## 重跑 seed

`seed_keys.cjs` 是幂等的——已有 N 把就跳过；不会创建重复。手动清空 `keys.jsonl`（或删文件）后可重新 seed。

## 相关

- 上游 API 文档：`../references/findagent-api.md`
- 交付协议：`../../../../hypertokens-tui/hypertokensagent/references/delivery-protocol.md`
- 库存补充：未来加 `scripts/replenish.cjs` 周期性检查 `expires_at` 并自动补开新 key