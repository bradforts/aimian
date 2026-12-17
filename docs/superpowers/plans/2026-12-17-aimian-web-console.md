# Aimian Web Console Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task.

**Goal:** Add Email + Password admin login and a clean, Thai-first React + Vite + Tailwind Web Console served by Aimian's Fastify server at `http://localhost:4000/`.

**Architecture:** Backend adds `admin_users` and `admin_sessions` collections in MongoDB, `scrypt` password hashing, `/v1/console/auth/*` cookie routes (`HttpOnly; SameSite=Lax` + `X-Aimian-Console: 1` CSRF guard), and `@fastify/static` serving `dist/web/` with SPA fallback. Frontend (`web/`) is a clean React 18 + Vite + Tailwind app communicating with `/v1/console/auth/*` and `/v1/*`.

**Tech Stack:** Fastify 5 + `@fastify/static` + Node `crypto.scryptSync`, React 18, Vite 6, Tailwind CSS 3, `lucide-react`, TypeScript, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-17-aimian-web-console-design.md`

## Global Constraints
- Never expose `AIMIAN_BOOTSTRAP_ADMIN_KEY` or provider raw API keys to the browser.
- Password hashing uses Node `crypto.scryptSync` + 16-byte random salt + `crypto.timingSafeEqual`.
- Cookie `aimian_console_session` is `HttpOnly; SameSite=Lax; Path=/`; only SHA-256 hash stored in `admin_sessions` with TTL on `expiresAt`.
- Cookie-authenticated state-changing requests (`POST`/`PATCH`/`DELETE`) require header `X-Aimian-Console: 1`.
- Existing `X-Aimian-Api-Key` behavior and all 77 existing tests must remain 100% passing.
- UI is Thai-first, light/clean aesthetic, uncluttered, easy to understand at a glance.

---

### Task 1: Admin Email/Password Auth Backend & Cookie Session Integration

**Files:**
- Modify: `src/config.ts`, `src/storage/types.ts`, `src/storage/mongoStore.ts`, `src/api/authPlugin.ts`, `src/api/app.ts`, `src/index.ts`, `.env.example`, `compose.yaml`
- Create: `src/security/passwords.ts`, `src/api/routes/consoleAuthRoutes.ts`
- Test: `tests/api/consoleAuth.test.ts`

**Interfaces:**
- Produces:
  - `hashPassword(password: string): string` & `verifyPassword(password: string, stored: string): boolean` in `src/security/passwords.ts`
  - `AdminUserDoc`, `AdminSessionDoc` + store methods (`createAdminUser`, `findAdminUserByEmail`, `findAdminUserById`, `createAdminSession`, `findAdminSessionByHash`, `deleteAdminSessionByHash`)
  - `ensureBootstrapAdminUser(store, email, password)` in `src/api/routes/consoleAuthRoutes.ts`
  - Routes: `POST /v1/console/auth/login`, `GET /v1/console/auth/me`, `POST /v1/console/auth/logout`
  - Cookie auth fallback in `src/api/authPlugin.ts` (when no `X-Aimian-Api-Key` header is present, accept valid `aimian_console_session` cookie as `admin` scope + enforce `X-Aimian-Console: 1` on mutating methods).

- [ ] **Step 1:** Write failing tests in `tests/api/consoleAuth.test.ts` covering `scrypt` hashing, login success/failure, `HttpOnly` cookie set, `GET /v1/console/auth/me`, accessing `GET /v1/providers` via cookie, CSRF rejection (`403`) on `POST /v1/providers` without `X-Aimian-Console: 1`, success with `X-Aimian-Console: 1`, and logout clearing session.
- [ ] **Step 2:** Run `npx vitest run tests/api/consoleAuth.test.ts` (verify RED).
- [ ] **Step 3:** Implement `passwords.ts`, config fields (`adminEmail`, `adminPassword`), storage collections/indexes, `consoleAuthRoutes.ts`, cookie support in `authPlugin.ts`, wiring in `app.ts`/`index.ts`, and `.env.example`/`compose.yaml`.
- [ ] **Step 4:** Run `npx tsc --noEmit && npx vitest run` (verify all existing 77 + new consoleAuth tests pass).
- [ ] **Step 5:** Commit.

---

### Task 2: Fastify Static SPA Serving + React/Vite/Tailwind Shell & Login Screen

**Files:**
- Modify: `package.json`, `tsconfig.json`, `src/api/app.ts`, `Dockerfile`
- Create: `vite.config.ts`, `tailwind.config.js`, `postcss.config.js`, `web/index.html`, `web/tsconfig.json`, `web/src/main.tsx`, `web/src/index.css`, `web/src/lib/api.ts`, `web/src/components/Layout.tsx`, `web/src/components/Toast.tsx`, `web/src/pages/LoginPage.tsx`, `web/src/App.tsx`
- Test: `tests/api/staticConsole.test.ts`

**Interfaces:**
- Produces:
  - `npm run build:web` (`vite build` -> `dist/web/`), `npm run build` (`tsc && vite build`)
  - Fastify serves `dist/web/` at `/` (with `skipAuth: true` and SPA fallback for non-`/v1/*` non-`/mcp` `GET` requests when `dist/web/index.html` exists)
  - Clean `apiFetch` helper in `web/src/lib/api.ts` (sets `credentials: 'include'` and `X-Aimian-Console: 1`)
  - Clean Thai Login screen + light-themed Sidebar/Header Layout shell.

- [ ] **Step 1:** Install frontend dependencies (`@fastify/static`, `react`, `react-dom`, `lucide-react`; dev: `vite`, `@vitejs/plugin-react`, `tailwindcss`, `postcss`, `autoprefixer`, `@types/react`, `@types/react-dom`).
- [ ] **Step 2:** Implement Fastify static serving in `src/api/app.ts` and test in `tests/api/staticConsole.test.ts` (verifying `/` serves HTML without auth while `/v1/providers` still returns `401`).
- [ ] **Step 3:** Scaffold `web/` with Vite + Tailwind + clean Thai Login screen & AppShell with placeholder pages for all 6 tabs.
- [ ] **Step 4:** Run `npm run build && npx vitest run tests/api/staticConsole.test.ts` (verify clean build & green tests).
- [ ] **Step 5:** Commit.

---

### Task 3: Overview & AI Providers Pages (Chat Models + Gemini Decision 2)

**Files:**
- Create: `web/src/pages/OverviewPage.tsx`, `web/src/pages/ProvidersPage.tsx`
- Modify: `web/src/App.tsx`

**Features:**
- `OverviewPage`: Live health badge, 4 summary metric cards (AI Providers, MCP Tools, Assistants, API Keys), interactive 3-step Quick Setup checklist with green checkmarks & jump buttons.
- `ProvidersPage`: Two clean sections ("โมเดลแชตหลัก" and "ตัวคัดกรองเร็ว — Decision Layer"), one-click vendor presets (DeepSeek, OpenAI, Claude, Gemini, Ollama, Gemini Decision 2, LLM Fallback, Custom), add/delete modal, and one-click **"ทดสอบการเชื่อมต่อ"** button showing green/red latency result.

- [ ] **Step 1:** Implement `OverviewPage.tsx` and `ProvidersPage.tsx` wired to `/health`, `/v1/providers`, `/v1/providers/:id/test`, `/v1/mcp/tools`, `/v1/assistants`, `/v1/api-keys`.
- [ ] **Step 2:** Verify `npm run build` (TypeScript + Vite) passes with 0 errors.
- [ ] **Step 3:** Commit.

---

### Task 4: API → MCP Capabilities & Assistants Pages

**Files:**
- Create: `web/src/pages/CapabilitiesPage.tsx`, `web/src/pages/AssistantsPage.tsx`
- Modify: `web/src/App.tsx`

**Features:**
- `CapabilitiesPage`: 3 clean sub-tabs:
  1. **รายการ Tools ทั้งหมด:** Searchable table with namespace pills, HTTP method badges, and 1-click policy dropdown (`🟢 ทำอัตโนมัติ (auto)` / `🟡 ขอยืนยันก่อน (confirm)` / `🔴 ปิดใช้งาน (deny)`) calling `PATCH /v1/mcp/tools/:toolName/policy`.
  2. **แปลง API เป็น MCP:** Toggle between "วาง OpenAPI (YAML/JSON)" and "กรอก Endpoint ง่ายๆ" (visual form builder for name, method, path, description, auth config) calling `POST /v1/mcp/apis` + list & delete registered specs.
  3. **MCP Server ภายนอก:** Register Streamable HTTP MCP server (`POST /v1/mcp/servers`), Refresh tools button, and delete.
- `AssistantsPage`: Visual Assistant card grid + clean modal to create/edit Assistants (name, `appId`, Chat Provider dropdown, optional Gemini Decision 2 dropdown, checkboxes for allowed MCP namespaces, System Prompt textarea, optional `skipRule` & `writeGuardrail` toggles).

- [ ] **Step 1:** Implement `CapabilitiesPage.tsx` and `AssistantsPage.tsx` and wire into `web/src/App.tsx`.
- [ ] **Step 2:** Verify `npm run build` passes with 0 errors.
- [ ] **Step 3:** Commit.

---

### Task 5: Chat Playground (Approval Cards & Decision Tester), API Keys Page & Final Verification

**Files:**
- Create: `web/src/pages/PlaygroundPage.tsx`, `web/src/pages/ApiKeysPage.tsx`
- Modify: `web/src/App.tsx`, `Dockerfile`

**Features:**
- `PlaygroundPage`:
  - Select any Assistant; auto-provisions/caches a runtime API key for that Assistant's `appId` in 1 click (or lets user paste an existing runtime key), optional `upstreamAuth` token drawer for testing protected APIs.
  - Clean Thai chat interface with message bubbles, tool-call trace badges, and **amber Approval Card** when Aimian returns `status: "awaiting_approval"` — showing tool name, editable JSON arguments, and **✅ อนุมัติ / ❌ ปฏิเสธ** buttons calling `/v1/approvals/:id/confirm` & `/reject`.
  - Secondary tab **"ทดสอบ Decision 2"** to call `POST /v1/decisions` directly with sample Thai presets.
- `ApiKeysPage`: List keys (`appId`, scopes, prefix, allowed namespaces), create new key modal with one-time copyable key banner + ready-to-use `curl` snippet, and revoke button.
- Update `Dockerfile` to copy `web/`, `vite.config.ts`, `tailwind.config.js`, `postcss.config.js` so Docker builds both backend and Web Console.

- [ ] **Step 1:** Implement `PlaygroundPage.tsx`, `ApiKeysPage.tsx`, update `App.tsx` and `Dockerfile`.
- [ ] **Step 2:** Run full `npm run build && npm test` (verify 0 errors and all tests green).
- [ ] **Step 3:** Commit and verify the live Aimian Web Console on `http://localhost:4000/`.
