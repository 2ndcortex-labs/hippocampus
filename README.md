# Hippocampus

Standalone, zero-dependency containerized central hub for **Work Orders**, **Progress Updates**, **Ideas**, and **Context / News / Information Feeds** — built on Node 22 + SQLite (WAL + FTS5) with a **REST API**, **StreamableHTTP MCP server (`/mcp`)**, and a lightweight **Web Console (`/`)**.

Hippocampus runs completely standalone for any agent, webhook, scraper, or team, and plugs directly into **CC Dispatch Works** via two environment settings (`SCL_HIPPOCAMPUS_URL` + `SCL_HIPPOCAMPUS_TOKEN`).

---

## Quick Start (Standalone Docker)

```bash
cp .env.example .env
# Edit .env with strong random tokens
docker compose up -d --build
curl -fsS http://127.0.0.1:8787/health
```

Open http://127.0.0.1:8787 and sign in with your `HIPPO_ADMIN_TOKEN`, `HIPPO_AGENT_TOKEN`, or `HIPPO_READ_TOKEN`.

### Railway + Private Cloudflare Tunnel (Zero Public Ports)

1. Mount a persistent volume at `/data` (`HIPPO_DB_PATH=/data/hippocampus.db`).
2. Set `HIPPO_ADMIN_TOKEN`, `HIPPO_AGENT_TOKEN`, `HIPPO_INGEST_TOKEN`, `HIPPO_READ_TOKEN`, and `CF_TUNNEL_TOKEN` (routing `https://hippocampus.<domain>` → `http://127.0.0.1:8787`).
3. Put `/` behind Cloudflare Access (`HIPPO_TRUST_CF_ACCESS=1`) and attach a path-scoped Cloudflare Access Bypass app for `/health`, `/mcp`, and `/api/*` (all strictly Bearer-token authenticated).

---

## Scoped Bearer Auth

| Env Var | Scope | Permissions |
|---|---|---|
| `HIPPO_ADMIN_TOKEN` | `admin` | Full read/write/delete/routing/summary/pruning (used by CC Dispatch Works) |
| `HIPPO_AGENT_TOKEN` | `agent` | Read/search/claim/update orders, post progress, post & search ideas/entries, `/mcp` |
| `HIPPO_INGEST_TOKEN` | `ingest` | Write-only `POST /api/orders/ingest`, `/api/ideas/ingest`, `/api/entries/ingest` |
| `HIPPO_READ_TOKEN` | `read` | Read-only `GET` across orders, progress, ideas, entries, summary |

---

## Core API Endpoints

- **Health & Summary:** `GET /health`, `GET /api/summary`
- **Work Orders & Progress:**
  - `POST /api/orders/ingest` *(write-only, `external_ref` idempotent)*
  - `GET /api/orders`, `POST /api/orders`, `GET /api/orders/:id`
  - `GET /api/workers/:slug/orders`, `POST /api/workers/:slug/orders`
  - `POST /api/workers/:slug/orders/claim` *(atomic priority claim)*
  - `PATCH /api/workers/:slug/orders/:id`
  - `GET /api/progress`, `GET /api/workers/:slug/progress`, `POST /api/workers/:slug/progress`
- **Ideas Inbox:**
  - `POST /api/ideas/ingest` *(write-only, `external_ref` idempotent)*
  - `GET /api/ideas`, `POST /api/ideas`, `GET /api/ideas/:id`, `PATCH /api/ideas/:id`
  - `POST /api/ideas/:id/route` *(atomic idea → work order)*
  - `POST /api/ideas/:id/route-project`, `POST /api/ideas/incorporate`
- **Context, News & Info (`entries` + SQLite FTS5):**
  - `POST /api/entries/ingest` *(single or bulk `{ items: [...] }`, supports `upsert: true`, `external_ref`, `ttl_hours` / `ttl_days`)*
  - `GET /api/entries?q=<fts>&kind=news&namespace=default&tag=ai&since=<iso>&limit=50`
  - `POST /api/entries`, `GET /api/entries/:id`, `PATCH /api/entries/:id`, `DELETE /api/entries/:id`
- **StreamableHTTP MCP (`POST /mcp`):**
  - Exposes scope-filtered tools: `post_entry`, `search_entries`, `get_entry`, `post_idea`, `list_ideas`, `route_idea_to_order`, `post_work_order`, `list_work_orders`, `claim_work_order`, `update_work_order`, `post_progress`, `list_progress`.

---

## Development & Tests

```bash
npm test
```
