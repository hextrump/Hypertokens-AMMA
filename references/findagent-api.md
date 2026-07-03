# Findagent API

## Base URLs

- Web/API gateway: `https://api.findagent.lol`
- Management API prefix: `/api/v1`
- Anthropic-compatible model endpoint: `/v1/messages`

## Authentication

Login:

```http
POST /api/v1/auth/login
Content-Type: application/json

{ "email": "...", "password": "..." }
```

The response contains `access_token`, optional `refresh_token`, `expires_in`, and `user`.
Use the access token as:

```http
Authorization: Bearer <access_token>
```

## Account And Inventory

Current user:

```http
GET /api/v1/auth/me
```

Available groups:

```http
GET /api/v1/groups/available
```

Observed useful groups:

- `id=2`, name `openai`, platform `openai`
- `id=12`, name `claude pro 满血`, platform `anthropic`, `allow_messages_dispatch=true`

## Sub Token Management

List keys:

```http
GET /api/v1/keys?page=1&page_size=20
```

Create a scoped key:

```http
POST /api/v1/keys
Content-Type: application/json

{
  "name": "buyer-or-order-name",
  "group_id": 12,
  "quota": 0.01,
  "expires_in_days": 1,
  "rate_limit_5h": 0.01,
  "rate_limit_1d": 0.01,
  "rate_limit_7d": 0.01
}
```

Other supported fields from the web app:

- `custom_key`
- `ip_whitelist`
- `ip_blacklist`
- `status`

Update key:

```http
PUT /api/v1/keys/<id>
```

Delete key:

```http
DELETE /api/v1/keys/<id>
```

Toggle status:

```http
PUT /api/v1/keys/<id>
{ "status": "active" | "disabled" }
```

## Claude Smoke Test

Use a scoped Anthropic-group sub token:

```http
POST /v1/messages
x-api-key: <sub-token>
anthropic-version: 2023-06-01
Content-Type: application/json

{
  "model": "claude-sonnet-4-6",
  "max_tokens": 4,
  "messages": [{ "role": "user", "content": "ping" }]
}
```

Expected minimal success: HTTP 200 with `content[0].text` similar to `pong`.

## Notes

- Do not expose full keys in logs.
- The ASP should create per-buyer scoped keys instead of selling the master account credential.
- Use `quota`, expiry, and rate limits as the primary vending controls.
