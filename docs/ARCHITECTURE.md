# Board — Internal REST Surface & Auth

> **Purpose.** This document maps the internal HTTP API of the Board server and its
> authentication model, so that downstream integrators (notably `lomza7/kp`, the Hermes
> Hotel app) can build against a stable contract without reverse-engineering the codebase.
>
> Scope is `server/` only. `cli/`, `ui/`, `skills/`, `packages/` are referenced when they
> expose types consumed by HTTP handlers.

## 1. Runtime & bootstrap

- **Framework:** Express 5.1 ([server/src/app.ts:135](../server/src/app.ts#L135))
- **Default port:** `3100`, auto-escalates if occupied ([server/src/index.ts:514](../server/src/index.ts#L514))
- **Entry point:** [server/src/index.ts:87 `startServer()`](../server/src/index.ts#L87)
- **App factory:** [server/src/app.ts `createApp()`](../server/src/app.ts)
- **JSON body limit:** 10 MB

## 2. Deployment modes

Driven by the `deploymentMode` config value ([server/src/middleware/auth.ts:21](../server/src/middleware/auth.ts#L21)):

| Mode | Behavior |
|---|---|
| `local_trusted` | No auth required. Every request is treated as instance-admin (`userId = "local-board"`, `isInstanceAdmin = true`). Intended for single-operator dev on loopback. |
| `authenticated` | Tokens required. Three strategies (see §3). |

Selection happens at process start; it is not per-request.

## 3. Authentication strategies (`authenticated` mode)

Resolution order is: **session cookie → Board API key → Agent JWT → anonymous** ([server/src/middleware/auth.ts:38-190](../server/src/middleware/auth.ts#L38)).

### 3.1 BetterAuth session (HTTP cookie)

Used by the Board web UI. If `opts.resolveSession(req)` yields a user, we populate
`req.actor` with `{ type: "board", userId, companyIds, memberships, isInstanceAdmin }`.
Membership rows come from the `company_memberships` table (see §5).

### 3.2 Board API key (bearer token)

Rows in the `boardApiKeys` table. SHA-256 hash comparison. Carries the owning user's id
and that user's memberships. Suitable for machine-to-machine calls where a human user is
the logical principal — **this is the natural bridge for downstream proxies like `kp`**.

### 3.3 Agent JWT (bearer token, self-signed)

Short-lived tokens minted by the server for running agents. Claims: `sub` (agentId),
`company_id`, `run_id`. Verified locally via
[server/src/agent-auth-jwt.ts](../server/src/agent-auth-jwt.ts). Actor becomes
`{ type: "agent", agentId, companyId, runId }`.

### 3.4 Anonymous fallback

No token → `req.actor = { type: "none" }`. Route-level assertions decide whether to 401
or continue (e.g. public claim endpoints).

## 4. Request actor model

```ts
type Actor =
  | { type: "board"; userId: string; companyIds: string[]; memberships: Membership[]; isInstanceAdmin: boolean }
  | { type: "agent"; agentId: string; companyId: string; runId?: string }
  | { type: "none" };
```

Set on `req.actor` by the global `actorMiddleware`
([server/src/middleware/auth.ts:21](../server/src/middleware/auth.ts#L21)). All
authorization helpers (`assertCompanyMember`, `assertInstanceAdmin`) read this.

## 5. Multi-tenancy model (already built)

- **`companies`** — one row per tenant.
- **`company_memberships`** — `(companyId, principalType, principalId, membershipRole, status)` with a unique index on `(companyId, principalType, principalId)`. `principalType` is `"user"` or `"agent"` (extensible). [packages/db/src/schema/company_memberships.ts](../packages/db/src/schema/company_memberships.ts)
- **`instance_user_roles`** — global roles (e.g. `instance_admin`).

No additional mapping table is needed for downstream integrators: a user in `kp`
provisioned in Board should receive a `company_memberships` row with `principalType = "user"`, `membershipRole = "owner"`.

## 6. REST surface — user-scoped routes

Prefix: `/api/`. All below assume `req.actor.type === "board"` (or `"agent"` where noted).
Counts and paths verified in [server/src/routes/](../server/src/routes/).

### 6.1 Health & session
| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/health` | DB ping. Public. |
| `GET` | `/api/auth/get-session` | BetterAuth — returns current session. |
| `PATCH` | `/api/auth/profile` | Update name / avatar. |

### 6.2 Companies
| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/companies` | Lists companies the actor is a member of. |
| `POST` | `/api/companies` | Create. **Currently not gated behind `assertInstanceAdmin`** — see §9. |
| `GET` | `/api/companies/:id` | Details. |
| `PATCH` | `/api/companies/:id` | Branding / settings. |
| `DELETE` | `/api/companies/:id` | Admin-only in spirit, gating TBD (§9). |

### 6.3 Agents (inside a company)
| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/agents?companyId=…` | List. |
| `POST` | `/api/agents` | Hire. Body includes `companyId`, `adapterType`, `adapterConfig`, `instructions`, `permissions`. |
| `GET/PATCH/DELETE` | `/api/agents/:id` | Read / update config / terminate. |
| `POST` | `/api/agents/:id/config-revisions/:revisionId/rollback` | Roll back to a prior config. |
| `POST` | `/api/agents/:id/runtime-state/reset-session` | Drop cached session (force fresh boot on next task). |
| `GET` | `/api/agents/:id/jobs` | Past runs. |

### 6.4 Issues (the task model)

> **Terminology note.** Upstream and Board call them `issues`, not `tasks`. An issue has a
> title, description, status, priority, assignee, optional parent/children, labels,
> comments, attachments, documents, and work-products. A `kp` "agent_task" maps 1:1 to a
> Board issue.

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/companies/:companyId/issues` | List, filterable by status / assignee / label. |
| `POST` | `/api/companies/:companyId/issues` | Create. Body: `{ title, description, priority?, assigneeId?, labels? }`. |
| `GET` | `/api/issues/:id` | Full. |
| `PATCH` | `/api/issues/:id` | Update arbitrary fields. |
| `DELETE` | `/api/issues/:id` | Delete. |
| `POST` | `/api/issues/:id/checkout` | Agent claims the issue for work. |
| `POST` | `/api/issues/:id/release` | Agent releases without finishing. |
| `POST` | `/api/issues/:id/children` | Sub-issue. |
| `GET/POST` | `/api/issues/:id/comments` | Thread. Agents post progress here. |
| `GET/POST` | `/api/issues/:id/attachments` | Multipart upload. |
| `GET/PUT` | `/api/issues/:id/documents[/:key]` | Structured output documents (Markdown, JSON, etc.). |
| `GET` | `/api/issues/:id/work-products` | Final deliverables. |
| `POST` | `/api/issues/:id/read` | Mark read (inbox). |
| `POST` | `/api/issues/:id/inbox-archive` | Archive. |

### 6.5 Projects & goals
| Method | Path | Notes |
|---|---|---|
| `GET/POST` | `/api/companies/:companyId/projects` | |
| `PATCH` | `/api/projects/:id` | |
| `GET/POST` | `/api/companies/:companyId/goals` | |

### 6.6 Plugins, secrets, assets, activity

Condensed — see routes in [server/src/routes/](../server/src/routes/):
plugins (install / enable / execute tools / webhooks), secrets (encrypted per company),
asset upload (multipart), activity log, approvals, routines, dashboard.

### 6.7 Public (unauthenticated)
| Method | Path | Notes |
|---|---|---|
| `GET/POST` | `/api/board-claim/:token[/claim]` | Account claim via invite token. |
| `POST` | `/api/cli-auth/generate-challenge` | CLI 2FA bootstrap. |

## 7. Real-time (WebSocket)

- **Endpoint:** `GET /api/companies/:companyId/events/ws` — WebSocket upgrade.
- **Auth:** same bearer token as HTTP; validates member-of-company before accepting.
- **Transport:** native `ws` package, JSON messages, 30 s ping/pong.
- **Scope:** one socket = one company. [server/src/realtime/live-events-ws.ts](../server/src/realtime/live-events-ws.ts)

No SSE, no Socket.IO.

## 8. Schema (tables relevant to external integrators)

| Table | Purpose |
|---|---|
| `companies` | Tenants. |
| `company_memberships` | `(company × principal)` with role/status. |
| `agents` | Per-company agent instances. |
| `issues` | Tasks. |
| `issue_comments`, `issue_attachments`, `issue_documents`, `issue_work_products` | Issue children. |
| `boardApiKeys` | Server-to-server tokens; SHA-256 hashed. |
| `company_secrets` | Encrypted secrets per company. |
| `activity_log` | Audit trail. |

Full list: [packages/db/src/schema/](../packages/db/src/schema/) (68 files at time of writing).

## 9. Known gaps & quirks

Flag these before wiring downstream integrations:

1. **Admin route gating.** `POST /api/companies` and `DELETE /api/companies/:id` do not currently call `assertInstanceAdmin`. Any authenticated actor can create or delete companies. Needs a fix before exposing to non-admin users.
2. **No per-IP loopback check.** `local_trusted` mode trusts every request regardless of source IP. A future `strict_loopback` mode should `require req.ip === 127.0.0.1`.
3. **No rate limiting.** Critically absent on `POST /api/plugins/:pluginId/tools/execute`.
4. **No CORS/CSRF middleware** at the Express layer. Deployments depend on a reverse proxy for these. Downstream integrators should call from server-side code (edge functions), not directly from browsers.
5. **Agent JWT secret** is configured at boot; rotation requires restart.

## 10. Integration contract for downstream apps

The recommended path for an external app (e.g. `lomza7/kp`) is:

1. Each end-user in the external app gets one company in Board, created at signup by an admin-scoped call to `POST /api/companies`, immediately followed by a `company_memberships` insert (or the route can do both atomically — see §11).
2. The external app stores `boardCompanyId` alongside its own user row.
3. A server-side **proxy** in the external app (not the browser) holds a Board API key per user (or a single admin key), signs outbound calls, scopes them by `companyId`.
4. For streaming agent chat, the proxy posts a comment to `/api/issues/:id/comments` and reads back via the per-company WebSocket.

This yields a clean separation: the external app owns auth and user identity; Board owns agents, tasks, and execution.

## 11. Follow-up server work

Small list, each a separate PR:

1. **Gate company CRUD** behind `assertInstanceAdmin` for `POST`/`DELETE /api/companies`. Expose a lower-privilege `POST /api/v1/companies/self` that creates a company + adds the caller as owner membership, for self-service signup flows.
2. **Opt-in Supabase JWT bearer strategy.** Add a 4th auth strategy in [server/src/middleware/auth.ts](../server/src/middleware/auth.ts) that verifies a Supabase-issued JWT against a configured JWKS URL. Keep it off by default; enable via `SUPABASE_JWKS_URL` env. Allows downstream apps to forward end-user JWTs instead of brokering Board API keys.
3. **Loopback-strict mode.** New `deploymentMode = "loopback_strict"` that only accepts requests from `127.0.0.1`/`::1`.
4. **Rate limit on plugin-tool execute** (simple sliding window per company).

These are non-breaking. `kp` does not strictly need any of them to ship — §10's proxy pattern works today with Board API keys.

## 12. Pointers

- Middleware: [server/src/middleware/auth.ts](../server/src/middleware/auth.ts) (194 lines)
- App bootstrap: [server/src/app.ts](../server/src/app.ts), [server/src/index.ts](../server/src/index.ts)
- Route index: `grep -rn "router.get\|router.post\|router.put\|router.patch\|router.delete" server/src/routes/`
- Schema index: [packages/db/src/schema/index.ts](../packages/db/src/schema/index.ts)
- Realtime: [server/src/realtime/live-events-ws.ts](../server/src/realtime/live-events-ws.ts)
- Shared types consumed by UI and external callers: [packages/shared/src/](../packages/shared/src/)
