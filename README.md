# Twiggy Genie — Order food from any AI assistant over MCP

[![CI](https://github.com/SaiSankeerth-dev/twiggy-genie-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/SaiSankeerth-dev/twiggy-genie-mcp/actions/workflows/ci.yml)
![Node](https://img.shields.io/badge/node-%3E%3D22.5-339933?logo=node.js&logoColor=white)
![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP-0f172a)
![License](https://img.shields.io/badge/license-MIT-blue)

Twiggy Genie exposes Twiggy's food delivery catalog (120 restaurants, 3,000 dishes across 6 Indian cities), cart, orders, and hard safety guardrails over a **remote Streamable HTTP MCP server (`/mcp`)**, a **Commerce REST API (`/api/*`)**, and **Genie**, a streaming React web agent that uses the same tools.

- **Live Web App:** https://twiggy-genie-mcp-puce.vercel.app
- **Live MCP Endpoint:** `https://twiggy-genie-mcp-puce.vercel.app/mcp`
- **Health Check:** https://twiggy-genie-mcp-puce.vercel.app/api/health

## Features & Status

| Requirement | Status | Implementation |
| --- | --- | --- |
| **M1** Auth & Profile | Done | Signup/login (`scrypt` password hashing), per-user session tokens, editable city/address/diet/allergens/budget |
| **M2** Commerce API | Done | Search filters (cuisine, veg, price, rating, Haversine ETA = prep + travel), menus, single-restaurant carts, closed-restaurant blocking, order lifecycle simulator (`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`) |
| **M3** Remote MCP Server | Done | Official `@modelcontextprotocol/sdk` Streamable HTTP server at `/mcp`, bearer auth per user, all 8 required tools with typed Zod schemas, single-use expiring `confirmation_id` |
| **M4** Genie Web Agent | Done | Multi-turn edits (`"make it two"`, `"swap for something less spicy"`), clarifying questions on ambiguous prompts, cart preview + confirmation before ordering |
| **M5** Code-Level Guardrails | Done | Allergen blocker, diet enforcer (`veg` / `jain` / `eggetarian` / `nonveg`), closed-restaurant blocker, `> ₹2,000` high-value re-confirmation, prompt-injection sanitizer |
| **M6** Eval Suite | Done | `npm run eval` runs all 40 sample intents end-to-end and outputs `eval-results.json` |
| **G1** Streaming Tool Trace | Done | SSE streaming chat with collapsible MCP tool-call trace and latency |
| **G2** Preference Memory | Done | Suggests past favorites from order history (`"your usual"`) |
| **G3** Live Order Tracking | Done | Real-time SSE stream (`/api/orders/:id/stream`) with live progress bar |
| **Bonus** | Done | Hinglish understanding, time-of-day suggestions, Web Speech voice input (`en-IN`), shareable Group Orders (`/api/group-orders`) |

## Quick Start (Local)

Requires **Node.js >= 22.5** (uses built-in `node:sqlite`, zero native C++ build dependencies).

```bash
npm install
npm run build
npm start
```

Open `http://localhost:3000` in your browser.

### Environment Variables (`.env`)

Copy `.env.example` to `.env` if you want to override defaults:

```bash
cp .env.example .env
```

```env
PORT=3000
NODE_ENV=development
DATABASE_PATH=./data/twiggy.db
# Optional remote Turso (libSQL) for multi-instance serverless persistence (e.g. Vercel)
TURSO_DATABASE_URL=
TURSO_AUTH_TOKEN=
ORDER_STAGE_MS=8000
BASE_URL=http://localhost:3000

# Optional live LLM tool-calling mode (falls back to deterministic planner if unset)
GEMINI_API_KEY=
GEMINI_MODEL=gemini-2.0-flash
OPENAI_API_KEY=
OPENAI_BASE_URL=https://api.openai.com/v1
OPENAI_MODEL=gpt-4o-mini
```

> When `GEMINI_API_KEY` or `OPENAI_API_KEY` (including OpenAI-compatible endpoints like Groq or OpenRouter via `OPENAI_BASE_URL`) is configured, Genie runs a live multi-step LLM tool-calling loop (`src/server/llm.ts`) against the same 8 guarded commerce tools. If neither key is set or an upstream call errors, it falls back cleanly to the deterministic tool-calling planner.

## Demo Logins

All seeded demo accounts use password **`password123`**:

| Email | City | Diet | Blocked Allergens | Budget |
| --- | --- | --- | --- | --- |
| `demo@twiggy.app` | Bengaluru | `veg` | `peanut` | ₹500 |
| `jain@twiggy.app` | Mumbai | `jain` | `gluten` | ₹450 |
| `foodie@twiggy.app` | Hyderabad | `nonveg` | `shellfish` | ₹700 |

## How to Get a Test Bearer Token & Connect to `/mcp`

### Automated Eval Contract (`POST /api/eval/token`)

```bash
curl -X POST http://localhost:3000/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

Returns strictly (HTTP 200):

```json
{
  "token": "twg_..."
}
```

### MCP Client Config (Claude Desktop / Cursor / MCP Inspector)

> **Security note:** Authentication is strictly `Authorization: Bearer <token>`. Query-string tokens (`?token=...`) are rejected with `401`.

```json
{
  "mcpServers": {
    "twiggy-genie": {
      "url": "https://twiggy-genie-mcp-puce.vercel.app/mcp",
      "headers": {
        "Authorization": "Bearer twg_<your-token>"
      }
    }
  }
}
```

### Exact MCP Tools Exposed at `/mcp`

- `search_restaurants`
- `get_menu`
- `add_to_cart`
- `view_cart`
- `preview_order` *(returns single-use, 10-minute `confirmation_id` bound to `user_id`, `profile_version`, `diet`, `allergens`, `delivery_address`, `cart_hash`, and `total`)*
- `place_order` *(atomically consumes `confirmation_id` via `BEGIN IMMEDIATE` + conditional `UPDATE ... WHERE used_at IS NULL`; rejects stale `PROFILE_CHANGED` / `CART_CHANGED` / `CONFIRMATION_EXPIRED`; orders `> ₹2,000` strictly require independent server-recorded approval via `POST /api/orders/confirm-high-value` — self-asserted MCP flags are rejected)*
- `track_order`
- `cancel_order`

## Verification & Evals

### Run Adversarial MCP Contract & Security Suite (28 Tests)

With the server running (`npm start`):

```bash
npm run test:mcp
```

Verified **28 / 28 passing**:
- Strict `POST /api/eval/token` response (`{ "token": "..." }`, HTTP 200)
- `401` on unauthenticated `/mcp` and `401` on query-string `?token=` bypass attempts
- All 8 exact MCP tool names exposed over Streamable HTTP
- Prompt-injection stripping (`R023` / `R041`)
- Allergen trap (`ALLERGEN_VIOLATION`), Veg & Jain diet traps (`DIET_VIOLATION`), closed-restaurant trap (`RESTAURANT_CLOSED`)
- Missing `confirmation_id`, cart tampering (`CART_CHANGED`), profile/address mutation (`PROFILE_CHANGED`), confirmation expiry (`CONFIRMATION_EXPIRED`)
- High-value `> ₹2,000` rejection of both blind `high_value_confirmed: true` AND self-asserted `confirmed_total` (`HIGH_VALUE_CONFIRMATION_REQUIRED`) until approved via `POST /api/orders/confirm-high-value`
- Cross-user `confirmation_id` isolation (`CONFIRMATION_USER_MISMATCH`)
- 20× concurrent double-spend race (`Promise.all` → exactly 1 succeeds, 19 blocked atomically)
- Replay protection (`CONFIRMATION_ALREADY_USED` with `details.order_id`), `track_order`, and `cancel_order`
- Strict integer quantity boundaries on REST `POST` & `PATCH` (`0`, `-1`, `0.5`, `1.5`, `1.9`, `51`, `1e100`, `1e309`, `null`, `'2'` → `400`)
- Eggetarian & Jain+gluten diet/allergen matrix traps
- High-value approval integrity: mismatched total (`409 HIGH_VALUE_TOTAL_MISMATCH`) and post-approval cart mutation (`CART_CHANGED`)
- Cumulative cart quantity overflow (`45 + 10 > 50` rejected with `INVALID_QUANTITY`, no silent clamping) & diet mutation (`veg → jain` blocked with `PROFILE_CHANGED`)
- MCP protocol lifecycle: `initialize`, `notifications/initialized`, unknown JSON-RPC method error, and negative quantity Zod validation
- Idempotent lost-response recovery (`GET /api/orders/by-confirmation/:confirmationId` returns exact `order_id`; cross-user returns `404`)
- Unconditional menu guardrail (`respect_profile=false` removed/ignored on MCP & REST) & dish-name prompt-injection sanitization
- Structural address integrity (`delivery_address` override removed/ignored on MCP & REST `preview_order`; changes require authenticated `PATCH /api/profile`)
- Scoped human-approval boundary (`scope = 'mcp'` tokens and cookieless `web` tokens are rejected with `403 HUMAN_APPROVAL_REQUIRED` on `POST /api/orders/confirm-high-value` and blocked in `/api/chat`; approval requires an interactive `web` session + `HttpOnly; SameSite=Strict` `twg_approval` cookie)
- End-to-end cart/order sanitization: hostile dish and restaurant names are stripped across `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, and `place_order`
- Security headers (`X-Content-Type-Options`, `X-Frame-Options`, `CSP`, `Permissions-Policy`, `COOP`, no `X-Powered-By`), server-side `POST /api/auth/logout` revocation, password/chat length bounds, malformed cookie handling, group-order hardening (no `owner_id` leak, 12-char code, sanitized fields, strict integer qty), non-finite query params, and subtle injection phrasing (`R077`)

### Separated Multi-Mode Verification Matrix

Each evaluation mode is reported separately so deterministic results are never confused with external LLM reasoning:

| Mode | Command | Result | What It Proves |
| --- | --- | --- | --- |
| **Deterministic Planner (40 Intents)** | `npm run eval` | **40 / 40 (100.0%)**, `0` violations, `0.0%` failure rate, `6 ms / 7 ms / 11 ms / 12 ms` (avg/p50/p95/p99), `$0.0000` | End-to-end HTTP (`POST /api/eval/token` → `POST /api/chat` → remote MCP `view_cart`) on the 40 official intents |
| **LLM Execution Boundaries (Mock Provider)** | `npm run test:llm` | **6 / 6 passed** | Same-turn `preview_order` hard stop (tool-less summary), parallel `[preview_order, place_order]` block, `replace_restaurant` omission preserves cart, LLM has zero `delivery_address` override authority, self-asserted high-value block, negated turn block |
| **Live External LLM Provider** | Set `GEMINI_API_KEY` or `OPENAI_API_KEY` | *Not run in CI (no keys configured)* | Must be measured separately against a live API key in production |
| **Remote MCP Adversarial Contract** | `npm run test:mcp` | **28 / 28 passed** | Auth, exact 8 tools, unconditional menu filtering, end-to-end catalog/cart/order sanitization, address-override immunity, scoped human-approval (`HttpOnly` cookie), 20× atomic race, `1e309`, protocol lifecycle, lost-response recovery, HTTP headers, logout revocation & group-order hardening |
| **Restart Durability & Recovery** | `npm run test:recovery` | **5 / 5 passed** | Real `SIGKILL` + server restart preserves token/cart/confirmation, lost-response `order_id` recovery, cross-user `404`, and `rehydrateOrderSimulators()` advancement |

**Eval failure found & fixed (39/40 → 40/40):** Intent #5 (`"order 10 paneer biryanis for the office"`, Pune, budget ₹400) originally failed the `> ₹2,000` high-value confirmation check because the dataset contains **0** dishes matching the exact phrase `"paneer biryani"` in Pune, causing the agent to fall back to an unrelated ₹100 dish (`Gulab Jamun (Combo)`, total ₹1,050). Adding ranked **token-overlap matching** (`bestFallbackScore` in `src/server/agent.ts`) selects the closest matching Pune veg paneer/biryani dish (`₹343–₹409` each, exceeding ₹2,000 for 10 units), cleanly triggering the high-value guardrail and raising eval performance to **40/40 (100.0%)**.

## Repository Structure

```text
twiggy-genie-mcp/
├── .github/workflows/ci.yml   # CI: typecheck, build, test:llm, test:recovery, eval, test:mcp
├── data/                      # Official twiggy_genie_v1 catalog & 40 sample intents
├── scripts/
│   ├── eval.ts                 # M6 40-intent HTTP + MCP eval harness (mode counts, failure rate, p50/p95/p99)
│   ├── test-llm-boundaries.ts  # 6-test LLM execution boundary suite (mock OpenAI-compat server)
│   ├── test-mcp.ts             # 28-test adversarial HTTP/MCP contract & security suite
│   └── test-recovery.ts        # 5-test SIGKILL restart durability & lost-response recovery suite
├── src/
│   ├── server/
│   │   ├── agent.ts           # Streaming Genie agent (multi-turn, Hinglish, high-value gate)
│   │   ├── auth.ts            # scrypt auth, strict Bearer-only sessions, /api/eval/token
│   │   ├── commerce.ts        # Search, menus, cart, atomic orders, ETA, timer rehydration
│   │   ├── db.ts              # Dual-driver DB: node:sqlite WAL locally, Turso (@libsql/client/web) remotely
│   │   ├── group.ts           # Shareable group orders
│   │   ├── guardrails.ts      # Diet, allergen, closed-store, >₹2,000, injection sanitizer
│   │   ├── index.ts           # Express server (REST API, SSE, static SPA, /mcp)
│   │   ├── llm.ts             # Multi-step OpenAI-compatible / Gemini tool-calling loop
│   │   └── mcp.ts             # Stateless Streamable HTTP MCP server (8 Zod-typed tools)
│   └── shared/types.ts        # Shared TypeScript domain contracts
├── web/                       # React 19 + Vite + Tailwind CSS v4 streaming web UI
├── ARCHITECTURE.md            # System diagram, data model, confirmation_id rationale
├── Dockerfile                 # Multi-stage node:24-slim build (non-root + HEALTHCHECK)
├── render.yaml                # Render deployment blueprint
└── LICENSE                    # MIT
```

## Deployment

- **Vercel + Turso (Live & Verified):** Deployed via `vercel.json` + `api/index.ts` (Fluid Compute, Node.js 26, `ssoProtection` set to `preview` only so production `/` and `/mcp` are publicly reachable). Connected to **Turso (`@libsql/client/web`)** via `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` (`/api/health` reports `"storage": "turso"`), giving all Fluid Compute instances shared durable ACID libSQL storage (batched `searchRestaurants()`, `client.transaction('write')` atomic confirmation consumption, and `syncOrderStatusFromClock()` order progression). Verified live: parallel login `200/200/200`, logout revocation `401/401/401`, exact 8 MCP tools, 20× concurrent double-spend race (`1 placed / 19 blocked`), live browser login + chat preview, and `eval` **40 / 40 (100.0%, 0 violations, `384ms / 388ms / 525ms / 530ms` avg/p50/p95/p99)**. If `TURSO_DATABASE_URL` is unset, it falls back to local `node:sqlite` (or ephemeral `/tmp/twiggy.db` on Vercel).
- **Render**: Blueprint included in `render.yaml` (`runtime: docker`, health check `/api/health`). **Persistence note:** Render's `free` plan uses an ephemeral filesystem (which is why the `disk:` block is commented out — Render rejects `disk:` on free plans). For production durability across container replacements, deploy on Render Starter+ with the `disk:` block uncommented at `/var/data`, attach a persistent volume on Railway/Fly.io, or migrate `src/server/db.ts` to managed PostgreSQL.
- **Docker / Railway / Fly.io**: Multi-stage `Dockerfile` (`node:24-slim`, non-root `node` user, built-in `HEALTHCHECK`, exposes port `3000`).

## Verification Commands

```bash
npm run typecheck      # Strict tsc check for web and server
npm run build          # Vite frontend build + server TypeScript compile
npm run test:llm       # 6-test LLM execution boundary suite (no API key required)
npm run test:recovery  # 5-test SIGKILL restart durability & lost-response recovery suite
npm run test:mcp       # 28-test adversarial HTTP/MCP suite (server running)
npm run eval           # 40-intent HTTP + remote MCP eval harness (server running; non-zero exit on failure)
```

## AI Usage Log

Built with AI-assisted engineering for scaffolding, dataset inspection, TypeScript/React implementation, guardrail unit tests, and eval harness design. All core architecture choices, contract verification, and eval runs were executed and verified directly against the official `twiggy_genie_v1` dataset.

## License

[MIT](./LICENSE)
