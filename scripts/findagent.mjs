#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const DEFAULT_BASE_URL = "https://api.findagent.lol";

function die(message, code = 1) {
  console.error(message);
  process.exit(code);
}

function mask(value) {
  if (!value) return value;
  if (value.length <= 12) return "***";
  return `${value.slice(0, 6)}...${value.slice(-4)}`;
}

function parseEnvFile(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  const text = fs.readFileSync(filePath, "utf8");
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!m) continue;
    out[m[1]] = m[2].replace(/^['"]|['"]$/g, "");
  }
  if (!out.FINDAGENT_EMAIL || !out.FINDAGENT_PASSWORD) {
    const email = lines.find((line) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(line));
    const password = email ? lines[lines.indexOf(email) + 1] : "";
    if (email && password) {
      out.FINDAGENT_EMAIL = email;
      out.FINDAGENT_PASSWORD = password;
    }
  }
  return out;
}

function loadConfig() {
  // AMMA repo root (scripts/..); .env lives there. Override with AMMA_ENV if needed.
  const skillDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const envPath = process.env.AMMA_ENV || path.join(skillDir, ".env");
  const fileEnv = parseEnvFile(envPath);
  return {
    envPath,
    baseUrl: process.env.FINDAGENT_BASE_URL || fileEnv.FINDAGENT_BASE_URL || DEFAULT_BASE_URL,
    email: process.env.FINDAGENT_EMAIL || fileEnv.FINDAGENT_EMAIL,
    password: process.env.FINDAGENT_PASSWORD || fileEnv.FINDAGENT_PASSWORD,
  };
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const item = argv[i];
    if (!item.startsWith("--")) {
      args._.push(item);
      continue;
    }
    const key = item.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      args[key] = true;
    } else {
      args[key] = next;
      i++;
    }
  }
  return args;
}

async function apiFetch(config, endpoint, options = {}) {
  const apiBase = `${config.baseUrl.replace(/\/$/, "")}/api/v1`;
  const res = await fetch(apiBase + endpoint, {
    ...options,
    headers: {
      "content-type": "application/json",
      "accept-language": "zh-CN",
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 500) };
  }
  return { status: res.status, ok: res.ok, json };
}

function unwrap(json) {
  return json && typeof json === "object" && "data" in json ? json.data : json;
}

async function login(config) {
  if (!config.email || !config.password) {
    die(`Missing findagent credentials. Check ${config.envPath}`);
  }
  const result = await apiFetch(config, "/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: config.email, password: config.password }),
  });
  if (!result.ok) {
    die(`Login failed: HTTP ${result.status}\n${JSON.stringify(result.json, null, 2)}`);
  }
  const data = unwrap(result.json);
  if (!data.access_token) {
    die(`Login response did not include access_token:\n${JSON.stringify(result.json, null, 2)}`);
  }
  return data;
}

function authHeaders(session) {
  return { authorization: `Bearer ${session.access_token}` };
}

function printJson(value) {
  console.log(JSON.stringify(value, null, 2));
}

function keySummary(key) {
  return {
    id: key.id,
    name: key.name,
    key: mask(key.key),
    status: key.status,
    quota: key.quota,
    quota_used: key.quota_used,
    usage_5h: key.usage_5h,
    usage_1d: key.usage_1d,
    usage_7d: key.usage_7d,
    rate_limit_5h: key.rate_limit_5h,
    rate_limit_1d: key.rate_limit_1d,
    rate_limit_7d: key.rate_limit_7d,
    expires_at: key.expires_at,
    group: key.group ? {
      id: key.group.id,
      name: key.group.name,
      platform: key.group.platform,
      allow_messages_dispatch: key.group.allow_messages_dispatch,
    } : undefined,
  };
}

async function getKeyById(config, session, keyId) {
  const result = await apiFetch(config, `/keys/${keyId}`, { headers: authHeaders(session) });
  if (!result.ok) die(`Get key failed: HTTP ${result.status}\n${JSON.stringify(result.json, null, 2)}`);
  return unwrap(result.json);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0] || "help";
  const config = loadConfig();

  if (command === "help" || args.help) {
    console.log(`Usage:
  node scripts/findagent.mjs login
  node scripts/findagent.mjs groups
  node scripts/findagent.mjs keys
  node scripts/findagent.mjs create-key --group 12 --quota 0.01 --days 1 --name ht-asp-smoke
  node scripts/findagent.mjs ping-claude --key-id 53
`);
    return;
  }

  const session = await login(config);

  if (command === "login") {
    printJson({
      baseUrl: config.baseUrl,
      access_token: mask(session.access_token),
      refresh_token: mask(session.refresh_token),
      expires_in: session.expires_in,
      user: session.user ? {
        id: session.user.id,
        email: session.user.email,
        role: session.user.role,
        status: session.user.status,
        run_mode: session.user.run_mode,
      } : undefined,
    });
    return;
  }

  if (command === "groups") {
    const result = await apiFetch(config, "/groups/available", { headers: authHeaders(session) });
    if (!result.ok) die(`Groups failed: HTTP ${result.status}\n${JSON.stringify(result.json, null, 2)}`);
    const groups = unwrap(result.json);
    printJson({
      count: Array.isArray(groups) ? groups.length : undefined,
      groups: Array.isArray(groups) ? groups.map((group) => ({
        id: group.id,
        name: group.name,
        platform: group.platform,
        status: group.status,
        subscription_type: group.subscription_type,
        allow_messages_dispatch: group.allow_messages_dispatch,
        description: group.description,
      })) : groups,
    });
    return;
  }

  if (command === "keys") {
    const page = Number(args.page || 1);
    const pageSize = Number(args["page-size"] || 20);
    const result = await apiFetch(config, `/keys?page=${page}&page_size=${pageSize}`, { headers: authHeaders(session) });
    if (!result.ok) die(`Keys failed: HTTP ${result.status}\n${JSON.stringify(result.json, null, 2)}`);
    const data = unwrap(result.json);
    printJson({
      total: data.total,
      page: data.page,
      page_size: data.page_size,
      keys: (data.items || []).map(keySummary),
    });
    return;
  }

  if (command === "create-key") {
    const groupId = Number(args.group || args.group_id);
    const quota = Number(args.quota);
    const days = Number(args.days || 1);
    const name = String(args.name || `ht-asp-${Date.now()}`);
    if (!groupId || !quota) die("create-key requires --group <id> and --quota <usd>");
    const body = {
      name,
      group_id: groupId,
      quota,
      expires_in_days: days,
      rate_limit_5h: Number(args["rate-5h"] || quota),
      rate_limit_1d: Number(args["rate-1d"] || quota),
      rate_limit_7d: Number(args["rate-7d"] || quota),
    };
    const result = await apiFetch(config, "/keys", {
      method: "POST",
      headers: authHeaders(session),
      body: JSON.stringify(body),
    });
    if (!result.ok) die(`Create key failed: HTTP ${result.status}\n${JSON.stringify(result.json, null, 2)}`);
    printJson(keySummary(unwrap(result.json)));
    return;
  }

  if (command === "ping-claude") {
    const keyId = args["key-id"] || args.key_id;
    if (!keyId) die("ping-claude requires --key-id <id>");
    const key = await getKeyById(config, session, keyId);
    if (!key.key) die(`Key ${keyId} did not include a usable key value`);
    const model = args.model || "claude-sonnet-4-6";
    const res = await fetch(`${config.baseUrl.replace(/\/$/, "")}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": key.key,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model,
        max_tokens: Number(args.max_tokens || 4),
        messages: [{ role: "user", content: "ping" }],
      }),
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text.slice(0, 500) };
    }
    printJson({
      status: res.status,
      key: keySummary(key),
      response: {
        id: json.id,
        type: json.type,
        role: json.role,
        model: json.model,
        stop_reason: json.stop_reason,
        usage: json.usage,
        content: Array.isArray(json.content) ? json.content.map((item) => ({
          type: item.type,
          text: typeof item.text === "string" ? item.text.slice(0, 80) : undefined,
        })) : undefined,
        error: json.error ? { type: json.error.type, message: json.error.message } : undefined,
        raw: json.raw,
      },
    });
    return;
  }

  die(`Unknown command: ${command}`);
}

main().catch((error) => die(error.stack || error.message || String(error)));
