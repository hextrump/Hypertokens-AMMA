// findagent-api.cjs
// Pure-functional wrapper around https://api.findagent.lol for vending bots.
//
// No I/O at import time. All exported functions take an explicit config object:
//   {
//     baseUrl: 'https://api.findagent.lol',
//     email:   '...',
//     password:'...',
//     envPath: '/path/to/.env',   // optional, only used for error messages
//     fetch:   customFetch,        // optional, defaults to global fetch
//   }
//
// Designed to be `require()`-ed from CommonJS callers (e.g. widgets/_delivery_bot.cjs)
// via dynamic import:  const api = await import('file:///.../findagent-api.cjs')
// (note: .cjs is plain CommonJS so dynamic import just works in Node 22+).
//
// Re-implements the small subset of findagent.mjs the vending bot needs:
//   - login(config)
//   - listGroups(session, config)
//   - createKey({groupId, quota, days, name, ...}, session, config)
// Plus two helpers shared with the CLI:
//   - maskKey(value)  -- never leak full sk- in logs
//   - unwrap(json)    -- findagent wraps payloads in {data: ...} on some endpoints

const DEFAULT_BASE_URL = 'https://api.findagent.lol';

function maskKey(value) {
  if (!value) return value;
  if (value.length <= 12) return '***';
  return value.slice(0, 6) + '...' + value.slice(-4);
}

function unwrap(json) {
  return json && typeof json === 'object' && 'data' in json ? json.data : json;
}

async function apiFetch(config, endpoint, options = {}) {
  const f = config.fetch || global.fetch;
  if (!f) throw new Error('findagent-api: no fetch available (Node >= 18 has global fetch)');
  const base = config.baseUrl.replace(/\/$/, '');
  const res = await f(base + '/api/v1' + endpoint, {
    ...options,
    headers: {
      'content-type': 'application/json',
      'accept-language': 'zh-CN',
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); }
  catch { json = { raw: text.slice(0, 500) }; }
  return { status: res.status, ok: res.ok, json };
}

async function login(config) {
  if (!config.email || !config.password) {
    const hint = config.envPath ? ` (check ${config.envPath})` : '';
    throw new Error('findagent-api: missing email/password' + hint);
  }
  const r = await apiFetch(config, '/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: config.email, password: config.password }),
  });
  if (!r.ok) {
    throw new Error(`findagent login failed: HTTP ${r.status} ${JSON.stringify(r.json).slice(0, 300)}`);
  }
  const data = unwrap(r.json);
  if (!data.access_token) {
    throw new Error('findagent login response missing access_token');
  }
  return data;
}

async function listGroups(session, config) {
  const r = await apiFetch(config, '/groups/available', {
    headers: { authorization: 'Bearer ' + session.access_token },
  });
  if (!r.ok) {
    throw new Error(`findagent listGroups failed: HTTP ${r.status}`);
  }
  return unwrap(r.json);
}

// Minimal key creation with safe defaults. Returns the full create-key response
// (incl. the raw `key` value, which the caller MUST treat as a secret).
// All rate limits default to the quota value (mirrors findagent.mjs behaviour).
async function createKey({ groupId, quota, days = 1, name, rate5h, rate1d, rate7d }, session, config) {
  if (!groupId || !quota) {
    throw new Error('createKey: groupId and quota are required');
  }
  const body = {
    name: name || `vm-bot-${Date.now()}`,
    group_id: groupId,
    quota,
    expires_in_days: days,
    rate_limit_5h: rate5h || quota,
    rate_limit_1d: rate1d || quota,
    rate_limit_7d: rate7d || quota,
  };
  const r = await apiFetch(config, '/keys', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + session.access_token },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    throw new Error(`findagent createKey failed: HTTP ${r.status} ${JSON.stringify(r.json).slice(0, 300)}`);
  }
  return unwrap(r.json);
}

module.exports = {
  DEFAULT_BASE_URL,
  maskKey,
  unwrap,
  login,
  listGroups,
  createKey,
};