# Aimian Web Console (Admin UI & Playground) — Design Spec

**วันที่:** 2026-12-17  
**สถานะ:** อนุมัติแล้ว (Email + Password Login + 6 หน้าหลัก)  
**แนวทางที่เลือก:** React 18 + Vite + Tailwind CSS build เป็น `dist/web/` เสิร์ฟผ่าน Fastify (`@fastify/static`) ที่ `http://localhost:4000/`

---

## 1. เป้าหมาย (Intent & Goals)
- ให้ผู้ใช้เปิดเว็บจัดการ **Aimian** ได้ทันทีที่ `http://localhost:4000/` ด้วยหน้าตาโทนสว่าง สะอาด ภาษาไทยเข้าใจง่าย ไม่ต้องพิมพ์ `curl` หรือ JSON เอง
- เข้าสู่ระบบด้วย **Email + Password** แบบเว็บทั่วไป (ตั้งบัญชีแอดมินเริ่มต้นจาก `.env`: `AIMIAN_ADMIN_EMAIL` / `AIMIAN_ADMIN_PASSWORD`) เก็บเซสชันใน `HttpOnly` cookie ไม่เปิดเผย Admin API Key ไว้ใน JavaScript ฝั่งเบราว์เซอร์
- ครอบคลุม 6 หน้าหลัก:
  1. **เข้าสู่ระบบ (Login):** Email + Password + "จำการเข้าสู่ระบบ"
  2. **📊 ภาพรวม (Overview):** การ์ดสรุปจำนวน AI Providers, MCP Tools, ผู้ช่วย, API Keys + แถบเช็กลิสต์เริ่มใช้งาน 3 ขั้นตอน
  3. **🤖 โมเดล AI (Providers):** แยกหมวดโมเดลแชต vs ตัวคัดกรองเร็ว (Gemini Decision 2), มี Preset ค่ายดังให้กดเลือก, ปุ่ม "ทดสอบการเชื่อมต่อ" แสดงผลเขียว/แดง
  4. **🔌 API → MCP (Capabilities):** ลงทะเบียน OpenAPI (YAML/JSON) หรือกรอก Endpoint ฟอร์มง่ายๆ, เชื่อม External MCP Server + Refresh, และตาราง Tools ทั้งหมดพร้อม Dropdown เปลี่ยนสิทธิ์รายเส้น (`auto` / `confirm` / `deny`)
  5. **🧠 ผู้ช่วย (Assistants):** สร้าง/แก้ผู้ช่วยแบบคลิกเลือกโมเดลหลัก + Decision 2 + ติ๊กชุด API/MCP + System Prompt
  6. **💬 ทดลองแชต (Playground) & 🔑 API Keys:** แชตทดสอบกับผู้ช่วยจริง (สร้าง/จำ Runtime Key ให้อัตโนมัติ 1 คลิก), แสดง badge เครื่องมือที่ AI เรียก, ขึ้นการ์ดสีเหลืองให้แก้ไขพารามิเตอร์ + กดอนุมัติ/ปฏิเสธ, มีส่วนทดสอบ Decision 2 และหน้าออก/คัดลอก/ยกเลิก API Keys

## 2. ความปลอดภัยของ Admin Web Session
- รหัสผ่านเก็บเฉพาะ hash ด้วย `crypto.scryptSync` + random salt (`scrypt$<saltHex>$<hashHex>`) และเปรียบเทียบด้วย `crypto.timingSafeEqual`
- Cookie `aimian_console_session` เป็น `HttpOnly; SameSite=Lax; Path=/` (เก็บเฉพาะ SHA-256 hash ใน MongoDB collection `admin_sessions` พร้อม TTL index ตาม `expiresAt`)
- ป้องกัน CSRF: คำขอที่เปลี่ยนแปลงข้อมูล (`POST`/`PATCH`/`DELETE`) ที่ยืนยันตัวตนด้วย session cookie ต้องมี header `X-Aimian-Console: 1` (เบราว์เซอร์ส่งข้ามโดเมนไม่ได้โดยไม่ผ่าน CORS preflight)
- `skipAuth: true` เปิดเฉพาะไฟล์ static ของหน้าเว็บ (`/`, `/assets/*`) และเส้น `/v1/console/auth/*`; เส้น `/v1/*` ทั้งหมดยังคงตรวจสิทธิ์เหมือนเดิม (ยอมรับทั้ง `X-Aimian-Api-Key` สำหรับภายนอก และ `aimian_console_session` cookie สำหรับ Admin Console)

## 3. แนวทางที่พิจารณา
1. **React + Vite + Tailwind เสิร์ฟใน Fastify ตัวเดียว (`dist/web/`) *(เลือก)*** — คอมโพเนนต์สะอาด เข้าชุดกับ `TaskManagementSystem-main` รันพอร์ตเดียว (`4000`) ทั้ง dev และ Docker
2. **HTML/JS ไฟล์เดียวไม่ผ่าน build** — ไม่เหมาะกับหน้าเว็บที่มี 6 หน้า ฟอร์ม dynamic และแชตโต้ตอบที่มีการ์ดอนุมัติ
3. **แยก Frontend Server อีก container** — เพิ่มความซับซ้อนในการ deploy และ CORS โดยไม่จำเป็น
