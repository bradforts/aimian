import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { BadRequestError, ConflictError, NotFoundError } from '../../runtime/toolLoop.js';
import { checkOutput, skillPrompt, skillSchema } from '../../runtime/skills.js';
import type { AdminRoutesDeps } from './adminRoutes.js';

export function registerSkillRoutes(app: FastifyInstance, { store, registry }: AdminRoutesDeps) {
  app.get('/v1/skills', async req => {
    const { appId } = z.object({ appId: z.string().min(1).optional() }).parse(req.query);
    return { skills: await store.listSkills(appId) };
  });
  app.post('/v1/skills', async (req, reply) => {
    const data = skillSchema.parse(req.body);
    const now = new Date();
    const doc = { ...data, id: 'sk_' + randomUUID(), createdAt: now, updatedAt: now };
    await store.createSkill(doc);
    return reply.code(201).send(doc);
  });
  app.put('/v1/skills/:id', async req => {
    const { id } = req.params as { id: string };
    const data = skillSchema.parse(req.body);
    const saved = await store.replaceSkill(id, data);
    if (!saved) throw new NotFoundError('ไม่พบ Skill ในแอปนี้');
    return saved;
  });
  app.delete('/v1/skills/:id', async req => {
    const { id } = req.params as { id: string };
    if ((await store.listAssistants()).some(a => a.skillIds?.includes(id))) {
      throw new ConflictError('กรุณานำ Skill ออกจากผู้ช่วยที่ใช้อยู่ก่อนลบ');
    }
    if (!await store.deleteSkill(id)) throw new NotFoundError('ไม่พบ Skill');
    return { deleted: true };
  });
  app.post('/v1/skills/validate', async req => skillSchema.parse(req.body));
  app.post('/v1/skills/test', async (req, reply) => {
    const { skill, providerId, input } = z.object({
      skill: skillSchema, providerId: z.string().min(1), input: z.string().trim().min(1).max(12000),
    }).parse(req.body);
    const doc = await store.getProvider(providerId);
    if (!doc || doc.role !== 'chat' || (doc.ownerAppId !== null && doc.ownerAppId !== skill.appId)) {
      throw new BadRequestError('เลือกโมเดลแชตที่แอปนี้ใช้ได้');
    }
    reply.header('Cache-Control', 'no-store');
    const result = await registry.getChatProvider(doc).complete({
      messages: [
        { role: 'system', content: [{ type: 'text', text: skillPrompt(skill) }] },
        { role: 'user', content: [{ type: 'text', text: input }] },
      ],
      maxTokens: 2048, timeoutMs: 45000,
    });
    let error: string | null = null;
    if (skill.output) {
      try { error = checkOutput(skill.output, JSON.parse(result.content)); }
      catch { error = 'ผลลัพธ์ไม่ใช่ JSON ที่ถูกต้อง'; }
    }
    return { content: result.content, error };
  });
}
