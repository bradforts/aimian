# Aimian — เอกสารออกแบบระบบ (Design Document)

**วันที่:** 2026-12-17  
**สถานะ:** รอตรวจทานและอนุมัติ  
**แนวทางสถาปัตยกรรมที่เลือก:** แนวทาง A — Modular Monolith พร้อม Built-in Runtime API-to-MCP Gateway

---

## 1. เจตนาและที่มา (Intent & Why)

โปรเจกต์เดิม (`TaskManagementSystem-main`) มีระบบ AI ฝังกระจายอยู่ในตัวแอปหลักหลายจุด (แชตเว็บ, LINE 1:1/กลุ่ม, Telegram, Facebook Messenger, สรุปลง Google Sheet, Checklist และ Gemini Decision 2) ทำให้เกิดปัญหาหลัก 4 ข้อ:
1. โค้ด AI ผูกติดกับฐานข้อมูลภายในของ TaskFlow แน่นมาก ทำให้ย้ายไปใช้กับระบบอื่นไม่ได้
2. ความสามารถของ AI (Tools) ถูกเขียนฝังตายตัว และในแชต 1:1 ใช้วิธียัดข้อมูลงานสูงสุด 200 งานลง prompt แบบอ่านอย่างเดียวและไม่จำประวัติสนทนา
3. การตั้งค่าโมเดล AI ทำได้เพียง 1 ค่ากลางทั้งระบบผ่าน `.env` และบังคับวิ่งผ่านรูปแบบ OpenAI-compatible อย่างเดียว
4. ตัวคัดกรองความเร็วสูงอย่าง **Gemini Decision 2** ถูกผูกติดอยู่ใน `checklist.ts` และหยุดทำงานทันทีหากเปลี่ยนโมเดลแชตหลักไปใช้ค่ายอื่น

**Aimian** ถูกสร้างขึ้นใหม่เพื่อเป็น **บริการ AI Assistant หลังบ้านแบบอิสระ (Headless AI Engine)** ที่มีเส้น API ของตัวเอง สามารถเพิ่มความสามารถใหม่ๆ ได้ทันทีด้วยการส่งสเปก API เข้ามาแปลงเป็น **MCP (Model Context Protocol)** และรองรับการเพิ่มหรือสลับโมเดล AI เจ้าไหนก็ได้โดยแยกบทบาทระหว่างโมเดลแชตหลักกับโมเดลตัดสินใจ (Decision Layer)

---

## 2. เป้าหมาย, นอกขอบเขต และสิ่งต้องห้าม (Goals, Non-Goals, Anti-Goals)

### Goals (เป้าหมายหลัก)
- **Headless AI API:** เปิดชุด REST API ของ Aimian เอง ให้แอปภายนอก (เช่น TaskFlow, เว็บอื่น, บอต LINE/Telegram หรือระบบใหม่ในอนาคต) เรียกใช้ได้อย่างสะอาด
- **Runtime API-to-MCP Gateway + External MCP Hub:** ส่ง OpenAPI 3.x หรือ JSON นิยาม endpoint เข้ามาลงทะเบียนแล้วแปลงเป็น MCP tools ให้ AI เรียกใช้ได้ทันทีโดยไม่ต้องเขียนโค้ดหรือรีสตาร์ต พร้อมรองรับการต่อ MCP Server ภายนอก
- **Pluggable AI by Role:** เพิ่ม/ตั้งค่า AI ได้หลากหลายเจ้าทั้งผ่าน API (runtime config) และผ่าน adapter interface โดยแยก **Chat Provider** ออกจาก **Decision Provider** (ใช้ **Gemini Decision 2** จับคู่กับ Claude, GPT, DeepSeek หรือ Ollama ได้อิสระ)
- **Per-API Auth & Per-Endpoint Write Safety:** ตั้งค่าวิธีส่งสิทธิ์ได้ราย API (forward token ของผู้ใช้แบบแยกตาม namespace หรือใช้ service API key) และตั้งนโยบายราย endpoint (`auto` / `confirm` / `deny`) พร้อม flow หยุดรออนุมัติก่อนแก้ไขข้อมูลจริง
- **Stateful Sessions + Stateless Runs:** จัดการโปรไฟล์ผู้ช่วย (Assistant Profile) และประวัติสนทนาพร้อมการย่อความอัตโนมัติใน Aimian และมีเส้น `/run` แบบครั้งเดียวจบสำหรับงานอัตโนมัติ/cron
- **Multi-App & Future Multi-Tenant Ready:** ใช้คลังกลางได้สะดวกตั้งแต่วันแรก และแยกสิทธิ์/ข้อมูลตาม `appId` พร้อมรองรับกรณีมีหลายเจ้าภายนอกมาใช้งานหรือเอาคีย์/API ของตัวเองมาเสียบในอนาคตได้โดยไม่ต้องรื้อฐานข้อมูล
- **Scale-ready Tool Selection:** รองรับระบบที่มี API จำนวนมากโดยกรองเฉพาะกลุ่ม tools ที่เกี่ยวข้องตาม Assistant Profile และผลคัดกรองจาก Decision Layer ก่อนส่งให้โมเดลหลัก

### Non-Goals (นอกขอบเขต v1)
- ตัวรับ Webhook และ UI ช่องทางแชต (LINE, Telegram, Messenger, Web Chat UI) — ให้อยู่ฝั่งแอปต้นทางที่เรียก Aimian
- งานตั้งเวลา (Cron / Scheduler เช่น สรุปรายวัน 17:30 น.) — ให้อยู่ฝั่งแอปต้นทางแล้วเรียก Aimian ผ่านเส้น stateless `/run` หรือ `/decisions`
- กฎเฉพาะโดเมนของ TaskFlow (เช่น การอ่าน/เขียน Google Sheet, regex ตั้งเตือนภาษาไทย, การ์ดอนุมัติของ LINE/Telegram) — ให้อยู่ฝั่ง TaskFlow หรือส่งมาในรูป Config/Profile
- หน้าเว็บ Admin Dashboard UI และระบบคิดเงิน/Billing — v1 จัดการทั้งหมดผ่าน Admin API ของ Aimian
- อินพุตรูปภาพ/ไฟล์แนบใน v1 — v1 โฟกัสข้อความ (Text) ให้เสถียรก่อน โดยออกแบบ schema ข้อความแบบ block array เผื่อขยายรับรูป/ไฟล์ใน v2 *(Designer's Call)*

### Anti-Goals (สิ่งที่ถือว่าออกแบบล้มเหลวแม้โค้ดจะรันได้)
- มีโค้ดหรือ schema ที่อ้างอิง TaskFlow/Google Sheets ฝังอยู่ในแกนของ Aimian
- บังคับว่า Decision Layer (Gemini Decision 2) ใช้ได้เฉพาะเมื่อโมเดลแชตหลักเป็น Gemini
- ยิงคำสั่งแก้ไข/ลบข้อมูล (`POST`/`PUT`/`PATCH`/`DELETE`) โดยละเมิดนโยบาย `confirm` หรือเก็บ user access token ดิบลงฐานข้อมูล หรือส่ง token ของ API หนึ่งรั่วไปยังอีก API หนึ่ง
- ยัดรายการ MCP tools ทั้งระบบ (เช่น 200+ เส้น) หรือประวัติแชตไม่จำกัดเข้าไปใน prompt ทุกครั้ง
- เปิดช่องให้รันคำสั่ง OS (`stdio` command) ผ่าน HTTP API (ป้องกัน RCE)
- บันทึก API Key, Secret หรือ Token ของผู้ใช้ลงใน log หรือคืนค่าดิบกลับทาง API

---

## 3. ข้อจำกัด (Constraints)

- **Runtime & Language:** TypeScript + Node.js 22 (ESM) เพื่อให้เข้าชุดกับ `TaskManagementSystem-main` และใช้ `@modelcontextprotocol/sdk` อย่างเป็นทางการได้เต็มประสิทธิภาพ *(Designer's Call)*
- **Database:** MongoDB 7+ (ผ่าน repository interface เพื่อสลับ DB ได้ในอนาคต) เพื่อให้ใช้โครงสร้าง Docker + MongoDB ร่วมกับสภาพแวดล้อมเดิมของผู้ใช้ได้ทันที *(Designer's Call)*
- **การเชื่อมต่อกับเว็บและระบบภายนอก (Inbound & Outbound Web Readiness):**
  - **ขาออก (Outbound → เว็บ/API ภายนอก):** ยิงออกไปยัง public HTTPS API และเว็บภายนอกได้ตามปกติ ตัวป้องกัน SSRF จะบล็อกเฉพาะ loopback/private IP/link-local/cloud metadata endpoint ที่ไม่ได้รับอนุญาต และเปิด allowlist สำหรับ service ภายใน/Docker ได้ผ่าน env `AIMIAN_OUTBOUND_ALLOWLIST` (เช่น `http://taskflow:3000`) รวมถึงรองรับ optional domain allowlist/denylist หากต้องการจำกัดปลายทางเพิ่มเติม
  - **ขาเข้า (Inbound ← เว็บอื่นเรียก Aimian):** รองรับการตั้งค่า **CORS** ผ่าน env `AIMIAN_CORS_ORIGINS` (รองรับหลาย origin สำหรับหลายเว็บ) และออก `X-Aimian-Api-Key` แยกตามแต่ละเว็บ/เจ้า (`appId`) พร้อม rate limit แยกตาม `appId`
- **Security & Secret Handling:**
  - Secret ที่เก็บในฐานข้อมูล (Provider API Keys, Upstream Service Keys) ต้องเข้ารหัสด้วย AES-256-GCM โดยใช้ `AIMIAN_ENCRYPTION_KEY` จาก environment
  - การเข้าถึง Aimian ใช้ header `X-Aimian-Api-Key` (ไม่ใช้ `Authorization` เพื่อไม่ให้ชนกับ user token ของระบบอื่น) โดยแยก scope เป็น `admin` (จัดการแพลตฟอร์ม/API keys/providers/mcp/assistants) และ `runtime` (คุย, รัน, อนุมัติ, decision ภายใต้ `appId` ของตัวเอง)
  - บูตสแตรปแอดมินคีย์แรกผ่าน env `AIMIAN_BOOTSTRAP_ADMIN_KEY` และจัดการคีย์อื่นผ่าน `/v1/api-keys`
- **Multi-Client / Tenancy Model (คลังกลาง + รองรับหลายเจ้าในอนาคต):**
  - ข้อมูล runtime (`assistants`, `sessions`, `messages`, `approvals`, `audit_logs`) แยกขาดตาม `appId` เสมอ — เจ้า A ไม่มีทางเห็นข้อมูลของเจ้า B
  - คลังทรัพยากร (`providers`, `mcp_api_specs`, `mcp_servers`) มีฟิลด์ `ownerAppId: string | null`:
    - `null` = คลังกลางของแพลตฟอร์ม (ใช้งานหลักใน v1 — แอดมินเพิ่มครั้งเดียว แล้วกำหนดสิทธิ์ให้แต่ละเว็บ/Assistant หยิบไปใช้ผ่าน `allowedNamespaces` / `allowedProviders`)
    - `<appId>` = ทรัพยากรเฉพาะของเจ้านั้น (BYOK / Bring Your Own API) ทำให้ในอนาคตเมื่อมีหลายเจ้าภายนอกมาใช้ สามารถแยก AI Key และ API ของแต่ละเจ้าได้ทันทีโดยไม่ต้องรื้อฐานข้อมูล
- **Reliability Bounds:** ตัว Tool Loop ต้องมีเพดานชัดเจน (จำนวนรอบสูงสุด, deadline รวมพร้อมกันเวลาสำรองสำหรับคำตอบสุดท้าย, ขนาดผลลัพธ์ tool สูงสุด) และ Decision Provider ต้องมี circuit breaker พักชั่วคราวเมื่อปลายทางล่มหรือ timeout เพื่อไม่ให้หน่วงคำขอหลัก

---

## 4. แนวทางสถาปัตยกรรมที่พิจารณา (Approaches)

1. **แนวทาง A: Modular Monolith พร้อม Built-in MCP Gateway *(ผู้ใช้เลือก)***
   - สร้างเป็นบริการ Node.js/TypeScript เดียวที่แบ่งโมดูลภายในด้วย boundary ที่ชัดเจน (`providers/`, `mcp/`, `runtime/`, `storage/`, `security/`, `api/`) พร้อมเปิด `/mcp` (Streamable HTTP) ให้ภายนอกต่อได้ด้วย
   - **ข้อดี:** รันง่าย (1 service + 1 MongoDB), เรียก API→MCP ภายในเร็วมากไม่มี network hop, ทำ approval pause/resume และการส่งต่อ token ของผู้ใช้ได้สะอาดและปลอดภัย และสามารถแยกโมดูล `mcp/` ออกเป็น service ต่างหากได้ในอนาคต
   - **ข้อแลกเปลี่ยน:** Agent Runtime และ MCP Gateway scale ไปพร้อมกันใน process เดียว (ขยายแนวนอนหลาย instance ได้เพราะ state อยู่ใน MongoDB)
2. **แนวทาง B: แยก 2 Service ตั้งแต่แรก (Aimian Core + Aimian MCP Gateway)**
   - แยก Gateway และ Agent Engine เป็น 2 โปรเจกต์สื่อสารกันผ่าน MCP Streamable HTTP
   - **ข้อดี:** แยก scale และขอบเขตความเสี่ยงตั้งแต่ต้น ทีมอื่นต่อ Gateway ตรงๆ ได้
   - **ข้อแลกเปลี่ยน:** เพิ่มความซับซ้อนในการ deploy, auth ระหว่าง service และการส่งต่อ user token/approval state ข้ามเครือข่ายตั้งแต่ v1
3. **แนวทาง C: ใช้ Proxy สำเร็จรูป (LiteLLM + OpenAPI-MCP Proxy) แล้วเขียนตัวครอบบางๆ**
   - **ข้อดี:** ได้รองรับ LLM จำนวนมากทันทีโดยไม่ต้องเขียน adapter เอง
   - **ข้อแลกเปลี่ยน:** โครงสร้างพื้นฐานหนัก (หลายภาษา/หลาย container), ไม่รองรับ Gemini Decision 2 endpoint โดยตรง และควบคุม per-endpoint approval + per-user auth forwarding ได้ยาก

**เหตุผลที่เลือกแนวทาง A:** ตอบโจทย์ประสิทธิภาพและความยืดหยุ่นของระบบใหญ่ได้จริง (horizontal scaling, Decision 2 routing, tool filtering, external MCP) โดยคงความเรียบง่ายในการดูแลและเข้าชุดกับระบบเดิมทันที

---

## 5. รายละเอียดการออกแบบระบบ (System Design)

### 5.1 โครงสร้างโมดูลภายใน (Module Boundaries)

```
Aimian Service (TypeScript / Node.js 22)
├── api/          HTTP routes (/v1/*), CORS, API key auth, rate limiter, validation, SSE streaming
├── providers/    Pluggable AI Registry
│   ├── chat/     ChatProvider interface + adapters (openai-compat, anthropic, gemini)
│   └── decision/ DecisionProvider interface + adapters (gemini-decision-2, llm-fallback)
├── mcp/          API-to-MCP Gateway + External MCP Client Hub + Optional /mcp Server
│   ├── parser/   OpenAPI 3.x & JSON manifest -> normalized ToolSpec
│   ├── executor/ HTTP dispatcher (namespace-scoped auth, SSRF guard, timeout/retry, truncation)
│   ├── clients/  External MCP server manager (Streamable HTTP via API; static-config-only stdio)
│   └── router/   Namespace/tag & Decision-assisted tool selector
├── runtime/      Agent Orchestrator
│   ├── pipeline  Decision Pre-Gate -> Tool Select -> Tool Loop -> Write Policy Gate
│   ├── approvals Pending approval state machine (pending -> executing -> completed/rejected/expired)
│   └── memory    Session history loader & rolling summary compaction
├── security/     AES-256-GCM secret vault, Aimian API key auth, SSRF validator, log redactor
└── storage/      Repository interfaces + MongoDB implementation
```

---

### 5.2 เส้น API ของ Aimian (API Surface)

ทุกคำขอ (ยกเว้น `GET /health`) ต้องส่ง header `X-Aimian-Api-Key: <key>`

- **รูปแบบ `upstreamAuth` แบบแยกตาม Namespace (กัน Token รั่วข้าม API):**
  ```json
  {
    "upstreamAuth": {
      "taskflow": {
        "bearerToken": "eyJ...",
        "headers": { "X-User-Id": "u-123" }
      }
    }
  }
  ```
  Aimian จะส่ง `upstreamAuth[namespace]` ไปให้เฉพาะ API/MCP ที่อยู่ใต้ `namespace` นั้นเท่านั้น ไม่มีทางส่ง token ของ `taskflow` หลุดไปหา API เจ้าอื่น และเก็บไว้เฉพาะใน memory ระหว่างประมวลผลคำขอ (**ไม่บันทึกลง DB**)

#### กลุ่ม 0: จัดการ Aimian API Keys (`admin`)
- `POST /v1/api-keys` — ออกคีย์ใหม่ (`appId`, `name`, `scopes: ("admin" | "runtime")[]`, `allowedNamespaces?: string[]`, `rateLimitPerMin?: number`) → คืน plaintext key ครั้งเดียวตอนสร้าง (เก็บใน DB เฉพาะ SHA-256 hash)
- `GET /v1/api-keys`, `DELETE /v1/api-keys/:id` (revoke)

#### กลุ่ม 1: จัดการ AI Providers (`admin`)
- `POST /v1/providers` — เพิ่ม provider (`name`, `ownerAppId?: string | null`, `role: "chat" | "decision"`, `adapter: "openai-compat" | "anthropic" | "gemini" | "gemini-decision-2" | "llm-decision-fallback"`, `baseUrl`, `defaultModel`, `apiKey`, `isDefault?: boolean`, `options` เช่น `noTemperature`, `noJsonMode`, `extraBody`, `stripChinese`, `fallbackChatProviderId`)
- `GET /v1/providers` — ดูรายการ providers (ไม่คืน `apiKey` จริง คืนเฉพาะ `hasApiKey: boolean`)
- `PATCH /v1/providers/:id` — อัปเดตการตั้งค่าหรือหมุนเวียน key
- `DELETE /v1/providers/:id` — ลบ provider (ป้องกันการลบหากยังมี Assistant ใช้อยู่ เว้นแต่ส่ง `?force=true`)
- `POST /v1/providers/:id/test` — ทดสอบการเชื่อมต่อกับ provider จริง

#### กลุ่ม 2: จัดการ Assistant Profiles (`admin`)
- `POST /v1/assistants` — สร้างโปรไฟล์ผู้ช่วย (`appId`, `name`, `systemPrompt`, `chatProviderId`, `modelOverride?`, `decisionProviderId?`, `decisionPolicy?`, `allowedNamespaces[]`, `allowedTools[]`, `deniedTools[]`, `loopConfig?`, `memoryConfig?`)
- `GET /v1/assistants`, `GET /v1/assistants/:id`, `PATCH /v1/assistants/:id`, `DELETE /v1/assistants/:id`

#### กลุ่ม 3: ตัวแปลง API เป็น MCP & เชื่อม MCP ภายนอก (`admin`)
- `POST /v1/mcp/apis` — ลงทะเบียน API เพื่อแปลงเป็น MCP tools ทันที
  - รองรับ 2 รูปแบบ:
    1. `format: "openapi"` — ส่ง OpenAPI 3.0 / 3.1 JSON (หรือ YAML string) พร้อม `namespace`, `ownerAppId?: string | null`, `baseUrlOverride?`, `authConfig`, `defaultWritePolicy?`
    2. `format: "manifest"` — ส่ง JSON รายการ endpoints โดยตรง:
       `{ namespace, ownerAppId?, baseUrl, authConfig, endpoints: [{ name, description, method, path, pathParams?, querySchema?, bodySchema?, headers?, policy?, tags? }] }`
  - คืนรายการ MCP tools ที่สร้างขึ้นทันที (เช่น `taskflow.list_tasks`, `taskflow.create_task`)
- `GET /v1/mcp/apis`, `PATCH /v1/mcp/apis/:id` (อัปเดตสเปก/re-sync tools), `DELETE /v1/mcp/apis/:id`
- `POST /v1/mcp/servers` — เชื่อม MCP Server ภายนอก **เฉพาะ `transport: "streamable-http"`** (`namespace`, `ownerAppId?: string | null`, `url`, `authConfig?`, `defaultPolicy?`) *(ส่วน `stdio` MCP ไม่รับผ่าน HTTP API เพื่อป้องกัน RCE — โหลดได้เฉพาะจากไฟล์ config ฝั่งเซิร์ฟเวอร์ `AIMIAN_STDIO_MCP_CONFIG` เมื่อเปิด `AIMIAN_ALLOW_STDIO_MCP=true` เท่านั้น)*
- `GET /v1/mcp/servers`, `POST /v1/mcp/servers/:id/refresh`, `DELETE /v1/mcp/servers/:id`
- `GET /v1/mcp/tools` — ดูรายการ MCP tools ทั้งหมด (กรองตาม `namespace`, `ownerAppId`, `sourceType`, `policy`, `tag` ได้)
- `PATCH /v1/mcp/tools/:toolName/policy` — ปรับนโยบายราย tool (`policy: "auto" | "confirm" | "deny"`, `tags[]`, `descriptionOverride?`)

#### กลุ่ม 4: คุยกับผู้ช่วย, ประวัติสนทนา และการรันครั้งเดียว (`runtime`)
- `POST /v1/sessions` — สร้างห้องคุย (`assistantId`, `externalUserId`, `metadata?`) → คืน `{ sessionId }`
- `GET /v1/sessions/:id/messages` — ดึงประวัติสนทนา (รองรับ pagination)
- `POST /v1/sessions/:id/messages` — ส่งข้อความคุย (ข้อความ v1 เป็น string หรือ content blocks แบบ text ที่เตรียมขยายรับ image/file ใน v2)
  - Request: `{ message, externalUserId, context?, upstreamAuth?, stream?: boolean, modelOverride? }`
  - หาก session นั้นยังมี approval สถานะ `pending` ค้างอยู่ → คืน `409 Conflict` พร้อม `{ error: "approval_pending", approvalId }` เพื่อกัน race condition และป้องกัน history ของ tool call เสียหาย
  - Response (JSON หรือ SSE stream):
    - กรณีตอบเสร็จ: `{ status: "completed", message: { role: "assistant", content }, model, usage, toolTraces[], skippedByDecision?: boolean }`
    - กรณีติด Write Policy (`confirm`): `{ status: "awaiting_approval", approval: { id, toolName, arguments, summary, expiresAt }, message?: { role: "assistant", content } }`
- `DELETE /v1/sessions/:id` — ลบห้องคุยและประวัติ
- `POST /v1/assistants/:id/run` — เรียกแบบ **Stateless** ไม่สร้าง/ไม่บันทึก session (รับ `messages` หรือ `input`, `externalUserId?`, `context?`, `upstreamAuth?`, `responseFormat?`) เหมาะสำหรับงานสรุปแชตกลุ่มหรือ cron job
  - หากระหว่าง `/run` AI เรียก tool ที่เป็น `confirm` → สร้าง `PendingApproval` แบบ `sessionId: null` และคืน `status: "awaiting_approval"` เพื่อให้ workflow แบบ cron (เช่น สรุปชีตตอน 17:30) ใช้ flow ยืนยันเดียวกันได้

#### กลุ่ม 5: ยืนยันคำสั่งแก้ไขข้อมูล (`runtime`)
- `GET /v1/approvals/:id` — ดูสถานะและรายละเอียดคำสั่งที่รออนุมัติ (ตรวจสิทธิ์ `appId` + `externalUserId`)
- `POST /v1/approvals/:id/confirm` — ยืนยันให้ลงมือทำ
  - Request: `{ externalUserId, upstreamAuth?, editedArguments? }` *(หากส่ง `editedArguments` ระบบจะ validate กับ JSON Schema ของ tool ก่อนยิงจริง)*
  - เปลี่ยนสถานะแบบ atomic (`pending → executing`), ยิง MCP tool จริง และรัน Main LLM ต่อจาก `loopSnapshot` จนจบ (หรือหยุดอีกหากมี `confirm` tool ตัวถัดไปในรอบเดียวกัน)
- `POST /v1/approvals/:id/reject` — ปฏิเสธคำสั่ง (`{ externalUserId, reason? }`)
  - เปลี่ยนสถานะเป็น `rejected` และส่งผลลัพธ์ tool จำลอง `{ status: "rejected_by_user", reason }` กลับเข้า `loopSnapshot` เพื่อให้ Main LLM ตอบปิดจังหวะอย่างสุภาพและรักษาความถูกต้องของคู่ `tool_call`/`tool_result` ในประวัติสนทนา

#### กลุ่ม 6: Decision Layer API (`runtime`)
- `POST /v1/decisions` — เรียก Decision Provider โดยตรง
  - Request: `{ providerId?, input: string, questions: Record<string, DecisionQuestion> }` (หากไม่ระบุ `providerId` จะใช้ provider ที่ตั้ง `role: "decision"` และ `isDefault: true`)
  - Response: `{ provider, model, answers: Record<string, DecisionAnswer>, latencyMs, degraded?: boolean }`

#### กลุ่ม 7: มาตรฐาน MCP Server Endpoint (Optional Exposure)
- `POST / GET / DELETE /mcp` — เปิดให้บริการ MCP Streamable HTTP (ควบคุมด้วย env `AIMIAN_EXPOSE_MCP_SERVER=false` โดยค่าเริ่มต้น, ป้องกันด้วย `X-Aimian-Api-Key` และจำกัดตาม `apiKey.allowedNamespaces`)
- **นโยบายความปลอดภัยบน `/mcp`:** เปิดเผยเฉพาะ tool ที่มี `policy = "auto"` เท่านั้น (ซ่อน `confirm` และ `deny` tools) เพื่อให้สอดคล้องกับ Anti-Goal #3 อย่างเคร่งครัด — งานเขียนที่ต้องยืนยันต้องวิ่งผ่าน `/v1/sessions` + `/v1/approvals` เสมอ

---

### 5.3 สถาปัตยกรรม Pluggable AI (`providers/`)

Aimian แยกการเชื่อมต่อ AI ออกเป็น **2 Interface หลักตามบทบาท**:

#### 1. `ChatProvider` — สำหรับการสนทนา, tool calling และการสรุปผล
- Interface กลาง: `complete(request: ChatRequest): Promise<ChatResponse>` และ `stream(request: ChatRequest): AsyncIterable<ChatChunk>`
- **Adapters ที่มาพร้อมระบบ:**
  - `openai-compat`: รองรับ OpenAI, DeepSeek, Groq, OpenRouter, Ollama, vLLM และ custom base URL ทุกตัว มีกลไก retry อัตโนมัติหากโมเดลปลายทางคืน `400` เพราะไม่รองรับ `response_format` หรือ `tools` (สืบทอดบทเรียนจาก `aiClient.ts` ของโปรเจกต์เดิม) และรองรับ option `stripChinese` สำหรับโมเดลที่หลุดอักษรจีนในภาษาไทย
  - `anthropic`: เชื่อมต่อ Anthropic Messages API (`/v1/messages`) โดยตรง รองรับ native `tool_use` และ option `noTemperature`
  - `gemini`: เชื่อมต่อ Gemini GenerateContent API โดยตรง รองรับ native function calling
- **การเพิ่ม AI ใหม่:**
  - หากรองรับ OpenAI-compatible หรือเป็นค่ายที่มี adapter อยู่แล้ว → เรียก `POST /v1/providers` เพิ่มได้ทันทีโดยไม่ต้องแก้โค้ด
  - หากเป็น protocol ใหม่ทั้งหมด → เขียน 1 ไฟล์ implement `ChatProvider` แล้วลงทะเบียนใน `ProviderRegistry`

#### 2. `DecisionProvider` — สำหรับการจำแนกประเภทความเร็วสูง (Classification / Pre-routing / Guardrail)
- **Wire Contract มาตรฐานของ Decision Question & Answer** (อ้างอิงจากสัญญาณจริงของ Gemini Decision 2 ใน `TaskManagementSystem-main/server/geminiDecision.ts`):
  ```ts
  type DecisionQuestion =
    | { type: 'choice'; instructions: string; criteria: Record<string, string> }
    | { type: 'noul'; instructions: string }; // yes/no probability question

  type DecisionAnswer =
    | { type: 'choice'; choice: string; confidence: number } // confidence in [0, 1]
    | { type: 'noul'; noul: number };                        // probability in [0, 1]
  ```
- **Adapters ที่มาพร้อมระบบ:**
  - `gemini-decision-2`:
    - Endpoint: `POST https://generativelanguage.googleapis.com/v1beta/decisions`
    - Headers: `content-type: application/json`, `x-goog-api-key: <apiKey>`
    - Body: `{ model: "gemini-decision-2", input, questions }`
    - Response: `{ answers: Record<string, DecisionAnswer> }`
    - Timeout 4,500ms + circuit breaker พัก 60 วินาทีเมื่อเกิด error หรือ timeout (และคืนผล fallback หรือ `degraded: true` แทนที่จะทำลายคำขอหลัก)
  - `llm-decision-fallback`:
    - แปลง `questions` (`choice` + `criteria`, `noul`) เป็นคำสั่ง structured JSON ให้ `ChatProvider` ตัวที่เร็วและถูกตอบและ validate ให้อยู่ในรูป `Record<string, DecisionAnswer>` แบบเดียวกัน 100% เพื่อให้ระบบทำงานต่อได้แม้ไม่ได้ตั้งค่า Gemini

**การจับคู่ข้ามค่าย:** ใน `Assistant` สามารถเลือก `chatProviderId` (เช่น Claude หรือ DeepSeek) แยกจาก `decisionProviderId` (เช่น Gemini Decision 2) ได้อิสระ 100%

---

### 5.4 ตัวแปลง API เป็น MCP & การจัดการสิทธิ์ (`mcp/`)

#### การแปลง OpenAPI / JSON Manifest → MCP Tool
- ทุก endpoint ที่ลงทะเบียนจะถูกแปลงเป็น `NormalizedTool`:
  - ชื่อ: `<namespace>.<operationName>` (sanitized ให้ตรงข้อกำหนดชื่อ tool ของทั้ง MCP และ LLM เช่น `[a-zA-Z0-9_.-]{1,64}`)
  - `inputSchema`: JSON Schema ที่รวม `path`, `query`, `headers` (เฉพาะที่ไม่ใช่ auth) และ `body` เข้าด้วยกันอย่างชัดเจน พร้อม description
  - `httpBinding`: เก็บข้อมูล mapping สำหรับประกอบ HTTP request กลับตอนเรียกจริง (`method`, `urlTemplate`, แหล่งของแต่ละ parameter)
- **นโยบายอ่าน/เขียนเริ่มต้น (Default Policy):**
  - `GET`, `HEAD`, `OPTIONS` → `auto`
  - `POST`, `PUT`, `PATCH`, `DELETE` → `confirm`
  - สามารถปรับราย tool ได้ผ่าน `PATCH /v1/mcp/tools/:toolName/policy` (`auto` | `confirm` | `deny`)

#### รูปแบบ Auth ต่อ API / External MCP (`authConfig`)
แต่ละ API spec หรือ External Streamable-HTTP MCP server ตั้งค่า auth แยกกันได้ 4 แบบ:
1. `none` — ไม่ใส่ auth header
2. `service_secret` — ฉีด API Key / Bearer Token ของระบบนั้นที่เข้ารหัสเก็บไว้ใน Aimian (รองรับ header ชื่อกำหนดเอง เช่น `X-API-Key` หรือ `Authorization: Bearer ...`)
3. `forward_user_token` — ดึง `upstreamAuth[namespace].bearerToken` จากคำขอปัจจุบันแล้วส่งต่อเป็น `Authorization: Bearer ...` (หากไม่มี token ของ namespace นั้น ให้ปฏิเสธการเรียก tool ทันที)
4. `forward_headers` — ส่งต่อชุด header ที่ระบุไว้ใน allowlist (เช่น `X-User-Id`, `X-Tenant-Id`) จาก `upstreamAuth[namespace].headers`

#### การคัดกรอง Tool ในระบบใหญ่ (Scale-ready Tool Selection)
1. กรองชั้นแรกตาม `Assistant.allowedNamespaces` / `allowedTools` / `deniedTools` และ `ownerAppId` (`null` หรือ `assistant.appId`)
2. หากจำนวน tool ที่เหลือยังเกินเพดาน (ค่าเริ่มต้น 20 tools — ปรับได้ใน Assistant config):
   - หากมี `DecisionProvider` → ส่งคำถาม `noul`/`choice` แยกราย namespace/tag เพื่อคัดเฉพาะกลุ่ม tool ที่เกี่ยวข้องกับคำถามปัจจุบัน
   - หากไม่มี `DecisionProvider` → คัดกรองด้วย keyword/tag scoring บน name/description/tags (และเปิด meta-tool `aimian.search_tools` ให้ LLM ค้นหา tool เพิ่มเองได้หากจำเป็น)

---

### 5.5 ลำดับการทำงานของ Agent Runtime, Decision Policy, Approval และ Session Memory (`runtime/`)

#### โครงสร้าง `Assistant.decisionPolicy` (ชัดเจน ไม่มีพฤติกรรมกำกวม)
- **`skipRule` (optional):** `{ questionKey, threshold, skipResponseText?, persistSkipped?: false }` — ใช้กับคำถามแบบ `noul` ใน Decision Pre-Gate หาก `noul >= threshold` ให้ข้ามการเรียก Main LLM และคืน `{ status: "completed", skippedByDecision: true, message: { role: "assistant", content: skipResponseText ?? "" } }` โดยไม่บันทึกข้อความคุยเล่นลง `messages` เมื่อ `persistSkipped` เป็น `false`
- **`routing` (optional):** `{ questions: Record<string, DecisionQuestion>, tagMap?: Record<string, string[]>, injectHintPrompt?: boolean }` — ใช้ผลลัพธ์จาก Decision Pre-Gate เพื่อ (1) เลือกเฉพาะกลุ่ม MCP tool ตาม `tagMap` และ (2) แนบสรุปสัญญาณคัดกรองเป็น hint block ให้ Main LLM (ไม่สลับโมเดลอัตโนมัติใน v1)
- **`writeGuardrail` (optional):** `{ instructions: string, minConfidence: number }` — ทำงานก่อนสร้าง `PendingApproval` สำหรับ tool ที่เป็น `confirm` โดยถาม `noul` ว่า "ผู้ใช้สั่งแก้ไขข้อมูลจริง ไม่ใช่แค่สอบถามหรือพูดลอยๆ ใช่หรือไม่?"
  - หาก `noul < minConfidence` → **บล็อกไม่สร้าง approval** และคืนผล tool จำลอง `{ status: "blocked_by_guardrail", reason: "intent_not_confirmed" }` กลับให้ Main LLM เพื่อให้ AI ถามยืนยันเจตนาผู้ใช้ก่อน
  - Guardrail มีสิทธิ์ **เบรกเท่านั้น** ไม่มีสิทธิ์ข้าม `confirm` policy (รักษา Anti-Goal #3)

#### ลำดับการทำงานหลัก (Execution Pipeline)

```
Client App ──POST /v1/sessions/:id/messages──▶ Aimian API
                                                  │
   ┌──────────────────────────────────────────────┘
   ▼
[1. ตรวจ pending approval (ถ้ามี → 409) + Load Assistant & Session History]
   │
   ▼
[2. Decision Pre-Gate (optional, ถ้าตั้งค่าใน Assistant)]
   │  • ใช้ DecisionProvider (เช่น Gemini Decision 2)
   │  • ถ้าเข้า skipRule → คืน skippedByDecision: true ทันที
   │  • คัดกลุ่ม MCP tools และสร้าง routing hint block
   ▼
[3. Main LLM + MCP Tool Loop]
   │  (จำกัด maxRounds=10, deadlineMs=45000, reserveFinalMs=8000, maxToolChars=40000)
   │
   ├── LLM ตอบข้อความปกติ ──▶ บันทึกลง Session ──▶ คืน status: "completed"
   │
   └── LLM เรียก Tool (1 หรือหลายตัวในรอบเดียวกัน)
         │
         │  * ถ้ารอบเดียวมีทั้ง auto และ confirm: รัน auto ทั้งหมดก่อน แล้วหยุดที่ confirm ตัวแรก
         │    โดยเก็บ tool calls ที่เหลือไว้ใน loopSnapshot (อนุมัติทีละรายการชัดเจน)
         │
         ├── policy = "deny"    ──▶ ส่งข้อความไม่อนุญาตกลับให้ LLM
         ├── policy = "auto"    ──▶ ยิง MCP Tool (ด้วย transient upstreamAuth[ns]) ──▶ วนกลับเข้า LLM
         └── policy = "confirm" ──▶ [Optional writeGuardrail: ถ้าไม่ผ่าน → ส่ง veto กลับให้ LLM]
                                    บันทึก PendingApproval (TTL 30 นาที, ไม่เก็บ user token)
                                    + บันทึก loopSnapshot ลง DB
                                    ──▶ คืน status: "awaiting_approval" ให้ Client App

Client App ──POST /v1/approvals/:id/confirm (แนบ upstreamAuth ใหม่)──▶ Aimian API
   │
   ▼
[4. Approval Resume]
   • ตรวจ appId + externalUserId + TTL
   • เปลี่ยนสถานะ pending → executing แบบ atomic (กันกดซ้ำ)
   • ยิง MCP Tool จริง (ใช้ editedArguments ที่ผ่าน schema validation หากมี)
   • โหลด loopSnapshot กลับมา: หากมี confirm tool ตัวถัดไปในรอบเดิม → หยุดสร้าง approval ถัดไป
     มิฉะนั้นส่งผล tool ทั้งหมดให้ Main LLM สรุปคำตอบต่อ
   • บันทึกผลลง Session + Audit Log ──▶ คืน status: "completed"
```

#### การจัดการประวัติสนทนา (Session Memory & Compaction)
- เก็บข้อความทั้งหมดใน collection `messages` ของ MongoDB (โครงสร้าง `content` เก็บเป็น text block เพื่อต่อยอด multimodal ได้ใน v2)
- เวลาโหลดส่งให้ LLM: ส่ง `session.summary` (ถ้ามี) + ข้อความล่าสุดตามงบประมาณ (ค่าเริ่มต้น 20 ข้อความล่าสุด)
- เมื่อจำนวนข้อความที่ยังไม่ได้ย่อเกินเกณฑ์ (เช่น 30 ข้อความ) จะเรียก `ChatProvider` สรุปข้อความเก่าไปอัปเดต `session.summary` แบบพื้นหลัง (non-blocking)

---

### 5.6 โครงสร้างข้อมูลหลักใน MongoDB (`storage/`)

| Collection | หน้าที่หลักและดัชนีสำคัญ |
|---|---|
| `api_keys` | SHA-256 hash ของ Aimian API Key, `appId`, `scopes` (`admin` / `runtime`), `allowedNamespaces[]`, `rateLimitPerMin`, สถานะใช้งาน |
| `providers` | การตั้งค่า AI Provider (`ownerAppId: string \| null`, `role`, `adapter`, `baseUrl`, `defaultModel`, `encryptedApiKey`, `isDefault`, `options`) |
| `mcp_api_specs` | สเปก API ที่ส่งมาแปลงเป็น MCP (`ownerAppId: string \| null`, `namespace` unique ร่วมกับ `ownerAppId`, `format`, `baseUrl`, `authConfig`, `encryptedSecret`, `spec`, `normalizedTools[]`) |
| `mcp_servers` | การตั้งค่า MCP Server ภายนอก (`ownerAppId: string \| null`, `namespace` unique ร่วมกับ `ownerAppId`, `transport`, `url`, `authConfig`, `encryptedAuth`, `cachedTools[]`) |
| `mcp_tool_policies` | นโยบาย override ราย tool (`ownerAppId`, `toolName`, `policy`, `tags`, `descriptionOverride`) |
| `assistants` | โปรไฟล์ผู้ช่วย (`appId`, `systemPrompt`, `chatProviderId`, `decisionProviderId`, `decisionPolicy`, `allowedNamespaces`, `loopConfig`, `memoryConfig`) |
| `sessions` | ห้องสนทนา (`appId`, `assistantId`, `externalUserId`, `summary`, `metadata`, `updatedAt`) |
| `messages` | รายการข้อความและ tool calls ในแต่ละ session (indexed ตาม `sessionId` + `createdAt`) |
| `approvals` | รายการรออนุมัติ (`appId`, `sessionId: string \| null`, `externalUserId`, `status`, `toolName`, `arguments`, `loopSnapshot`, `expiresAt` พร้อม TTL index) |
| `audit_logs` | บันทึกการใช้งาน: `appId`, `sessionId`, provider ที่เรียก, tool ที่เรียก, latency, status, error ที่ตัด secret แล้ว |

---

### 5.7 ตัวอย่างการเชื่อมต่อจาก `TaskManagementSystem-main` และเว็บอื่นๆ (Reference Integration)

1. ฝั่ง **TaskFlow** (หรือเว็บอื่น) เปิด REST API ของตัวเองพร้อม OpenAPI spec (หรือ JSON manifest)
2. แอดมินลงทะเบียนสเปก API เข้ามาที่ `POST /v1/mcp/apis` ใน Aimian (เช่น namespace `taskflow` ตั้ง `GET` เป็น `auto` และ `POST/PATCH/DELETE` เป็น `confirm`)
3. เพิ่ม Providers ใน Aimian: เช่น DeepSeek หรือ Claude (`role: "chat"`) และ Gemini Decision 2 (`role: "decision"`, `isDefault: true`)
4. ออก `X-Aimian-Api-Key` ให้แต่ละเว็บ (`appId: "taskflow"`, `appId: "web-b"`) พร้อมตั้งค่า `AIMIAN_CORS_ORIGINS` สำหรับเว็บที่เรียกตรง
5. สร้าง Assistant Profiles เช่น `taskflow-personal-chat` (มี session memory) และ `taskflow-group-summary` (ใช้คู่กับ Decision 2)
6. แอปต้นทางเรียก `POST /v1/sessions/:id/messages` (หรือ `/run` / `/decisions`) พร้อมแนบ `upstreamAuth` เฉพาะ namespace — ถ้า Aimian คืน `awaiting_approval` ฝั่งแอปแสดงปุ่มยืนยันแล้วส่ง `POST /v1/approvals/:id/confirm` กลับมาที่ Aimian

---

## 6. สิ่งที่มอบให้ผู้สร้างตัดสินใจเอง (Left to the Builder)

- การเลือก HTTP framework ภายใน Node.js/TypeScript (เช่น Fastify หรือ Express 5) และ schema validation library (เช่น Zod หรือ TypeBox)
- รูปแบบการแบ่งโฟลเดอร์ย่อย, structured logger (เช่น Pino) และรูปแบบการจัดการ error codes ภายใน
- การตั้งค่า Docker / `compose.yaml` สำหรับรัน Aimian คู่กับ MongoDB และการสร้าง MongoDB indexes ตอนเริ่มเซิร์ฟเวอร์
- โครงสร้างชุดเทสต์ (unit tests สำหรับ parser/auth/SSRF/loop/approval state machine และ integration tests ด้วย `mongodb-memory-server` + mock upstream APIs / mock AI providers)

---

## 7. สรุปรายการที่ผู้ออกแบบตัดสินใจเป็นค่าเริ่มต้น (Designer's Calls)

เพื่อให้คุณตรวจสอบตอนอ่านเอกสารก่อนอนุมัติ:
1. **Stack หลัก:** TypeScript + Node.js 22 + MongoDB (เข้าชุดกับ `TaskManagementSystem-main` และ `@modelcontextprotocol/sdk`)
2. **ข้อมูลขาเข้า v1 เป็นข้อความล้วน (2A):** ออกแบบโครงสร้างข้อความเผื่อ multimodal ใน v2 ไว้แล้ว แต่ v1 โฟกัสข้อความให้เสถียรและส่งมอบได้เร็ว (หากอยากรับรูปภาพ/ไฟล์ตั้งแต่ v1 แจ้งเปลี่ยนได้เลยครับ)
3. **ความปลอดภัยของ `upstreamAuth`:** แยกส่งเป็น `upstreamAuth[namespace]` เพื่อกัน user token ของเว็บหนึ่งรั่วไปยัง API ของอีกเว็บ และไม่เก็บ token ดิบลงฐานข้อมูลตอนหยุดรออนุมัติ
4. **กติกา Approval State Machine:** ถ้ารอบเดียวมีหลาย tool ให้รัน `auto` ทั้งหมดก่อนแล้วหยุดทีละ `confirm`; หากผู้ใช้ส่งข้อความใหม่ขณะมี approval ค้างให้คืน `409 Conflict`; หากกด `reject` ให้ส่งผลลัพธ์จำลองกลับเข้า LLM เพื่อปิดบทสนทนาอย่างถูกต้อง; และรองรับ `PendingApproval` ในเส้น `/run` ด้วย (`sessionId: null`)
5. **นโยบาย `/mcp` Endpoint และ `stdio` MCP:** เส้น `/mcp` (ปิดไว้เป็นค่าเริ่มต้น) เปิดเผยเฉพาะ `auto` tools ไม่เปิด `confirm` tools; และไม่รับคำสั่ง `stdio` ผ่าน HTTP API เพื่อป้องกัน RCE (โหลดได้เฉพาะจากไฟล์ config ฝั่งเซิร์ฟเวอร์เมื่อเปิด flag)
6. **Decision Fallback & Guardrail:** มี `llm-decision-fallback` ให้ใช้แทน Gemini Decision 2 ได้ และ `writeGuardrail` ทำหน้าที่เบรกเท่านั้น ไม่มีสิทธิ์ข้ามขั้นตอน `confirm`
7. **API Key Bootstrapping & Editable Approval:** บูตสแตรป admin key แรกผ่าน env + จัดการคีย์อื่นผ่าน `/v1/api-keys` และอนุญาตให้ส่ง `editedArguments` ตอนกด confirm (ผ่าน JSON Schema validation ก่อนยิงจริง)
