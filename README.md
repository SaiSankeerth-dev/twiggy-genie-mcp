# Twiggy Genie — Order food from any AI assistant over MCP

[![CI](https://github.com/SaiSankeerth-dev/twiggy-genie-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/SaiSankeerth-dev/twiggy-genie-mcp/actions/workflows/ci.yml)
![Node](https://img.shields.io/badge/node-%3E%3D22.5-339933?logo=node.js&logoColor=white)
![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP-0f172a)
![License](https://img.shields.io/badge/license-MIT-blue)

Twiggy Genie exposes Twiggy's food delivery catalog (120 restaurants, 3,000 dishes across 6 Indian cities), cart, orders, and hard safety guardrails over a **remote Streamable HTTP MCP server (`/mcp`)**, a **Commerce REST API (`/api/*`)**, and **Genie**, a streaming React web agent that uses the same tools.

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
ORDER_STAGE_MS=8000
BASE_URL=http://localhost:3000
```

> Genie runs out of the box using a deterministic tool-calling planner (`mode: 'deterministic'`) with zero external API keys required. The typed `AgentResult` contract (`mode: 'llm' | 'deterministic'`) keeps the agent ready to plug in an external LLM provider later without changing the MCP or guardrail layers.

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

Returns:

```json
{
  "token": "twg_...",
  "user": { "id": "U_EVAL_...", "diet": "veg", "allergens": ["peanut"], "city": "Bengaluru", "budget": 500 }
}
```

### MCP Client Config (Claude Desktop / Cursor / MCP Inspector)

```json
{
  "mcpServers": {
    "twiggy-genie": {
      "url": "https://<your-deployed-url>/mcp",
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
- `preview_order` *(returns single-use, 10-minute `confirmation_id`)*
- `place_order` *(requires valid `confirmation_id`; requires `high_value_confirmed: true` above ₹2,000)*
- `track_order`
- `cancel_order`

## Verification & Evals

### Run MCP Contract & Guardrail Tests

With the server running (`npm start`):

```bash
npm run test:mcp
```

Verifies: `/api/health`, 401 on unauthenticated `/mcp`, `POST /api/eval/token`, all 8 exact MCP tool names, prompt-injection stripping (`R023`/`R041`), allergen trap, diet trap, closed-restaurant trap, missing `confirmation_id`, `> ₹2,000` high-value trap, cross-user `confirmation_id` isolation, replay attack protection, `track_order`, and `cancel_order`.

### Run M6 Eval Harness (40 Intents)

```bash
npm run eval
```

Latest measured run (`eval-results.json`, `deterministic-tool-agent` mode):

| Metric | Result |
| --- | --- |
| Task success rate | **40 / 40 (100.0%)** |
| Constraint violations (diet / allergen) | **0** |
| Average tool calls / intent | **4.3** |
| Average latency | **19 ms** |
| Estimated LLM cost | **$0.0000** |

**Eval failure found & fixed (39/40 → 40/40):** Intent #5 (`"order 10 paneer biryanis for the office"`, Pune, budget ₹400) originally failed the `> ₹2,000` high-value confirmation check because the dataset contains **0** dishes matching the exact phrase `"paneer biryani"` in Pune, causing the agent to fall back to an unrelated ₹100 dish (`Gulab Jamun (Combo)`, total ₹1,050). Adding ranked **token-overlap matching** (`bestFallbackScore` in `src/server/agent.ts`) lets the agent select the closest matching paneer/biryani dish in the city (₹343–₹409 each, exceeding ₹2,000 for 10 units), cleanly triggering the high-value guardrail and raising eval performance to **40/40 (100.0%)**.

## Repository Structure

```text
twiggy-genie-mcp/
├── .github/workflows/ci.yml   # CI: typecheck, build, 40-intent eval, live /mcp tests
├── data/                      # Official twiggy_genie_v1 catalog & 40 sample intents
├── scripts/
│   ├── eval.ts                # M6 40-intent evaluation harness (non-zero exit on failure)
│   └── test-mcp.ts            # Live /mcp contract & adversarial guardrail test suite
├── src/
│   ├── server/
│   │   ├── agent.ts           # Streaming Genie agent (multi-turn, Hinglish, trace events)
│   │   ├── auth.ts            # scrypt auth, SHA-256 session tokens, /api/eval/token
│   │   ├── commerce.ts        # Search, menus, cart, orders, Haversine ETA, SSE simulator
│   │   ├── db.ts              # node:sqlite WAL database & deterministic dataset seeder
│   │   ├── group.ts           # Shareable group orders
│   │   ├── guardrails.ts      # Diet, allergen, closed-store, >₹2,000, injection sanitizer
│   │   ├── index.ts           # Express server (REST API, SSE, static SPA, /mcp)
│   │   └── mcp.ts             # Stateless Streamable HTTP MCP server (8 Zod-typed tools)
│   └── shared/types.ts        # Shared TypeScript domain contracts
├── web/                       # React 19 + Vite + Tailwind CSS v4 streaming web UI
├── ARCHITECTURE.md            # System diagram, data model, confirmation_id rationale
├── Dockerfile                 # Multi-stage node:24-slim build (non-root + HEALTHCHECK)
├── render.yaml                # Render deployment blueprint
└── LICENSE                    # MIT
```

## Deployment

- **Render**: Blueprint included in `render.yaml` (`runtime: docker`, health check `/api/health`).
- **Docker / Railway / Fly.io**: Multi-stage `Dockerfile` (`node:24-slim`, non-root `node` user, built-in `HEALTHCHECK`, exposes port `3000`).

## Verification Commands

```bash
npm run typecheck   # Strict tsc check for web and server
npm run build       # Vite frontend build + server TypeScript compile
npm run eval        # 40-intent M6 harness (exits non-zero on failure/violation)
npm run test:mcp    # Live /mcp contract & guardrail suite (server running)
```

## AI Usage Log

Built with AI-assisted engineering for scaffolding, dataset inspection, TypeScript/React implementation, guardrail unit tests, and eval harness design. All core architecture choices, contract verification, and eval runs were executed and verified directly against the official `twiggy_genie_v1` dataset.

## License

[MIT](./LICENSE)
