import { z } from 'zod';
import type { AimianStore, SkillDoc } from '../storage/types.js';
import { BadRequestError } from './toolLoop.js';

// Deliberately small, non-executable JSON Schema subset shared by the prompt and playground.
type Shape = {
  type: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null';
  properties?: Record<string, Shape>;
  required?: string[];
  items?: Shape;
  description?: string;
  additionalProperties?: boolean;
};
function validShape(raw: unknown, depth = 0): raw is Shape {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || depth > 8) return false;
  const node = raw as Shape;
  const fields = ['type', 'description'];
  if (node.description !== undefined && typeof node.description !== 'string') return false;
  if (node.type === 'object') {
    fields.push('properties', 'required', 'additionalProperties');
    if (node.additionalProperties !== undefined && typeof node.additionalProperties !== 'boolean') return false;
    const props = node.properties === undefined ? {} : node.properties;
    if (!props || typeof props !== 'object' || Array.isArray(props)) return false;
    if (!Object.entries(props).every(([name, shape]) => !/[.$]/.test(name) && validShape(shape, depth + 1))) return false;
    if (node.required !== undefined && (!Array.isArray(node.required) ||
        !node.required.every(k => typeof k === 'string' && Object.hasOwn(props, k)))) return false;
  } else if (node.type === 'array') {
    fields.push('items');
    if (!validShape(node.items, depth + 1)) return false;
  } else if (!['string','boolean','integer','number','null'].includes(node.type)) return false;
  return Object.keys(node).every(k => fields.includes(k));
}

export const skillSchema = z.object({
  appId: z.string().trim().min(1).max(128),
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(500).default(''),
  version: z.string().trim().min(1).max(32).default('1.0.0'),
  enabled: z.boolean().default(true),
  command: z.string().trim().regex(/^(?:\/[a-zA-Z0-9_-]{1,48})?$/).default(''),
  instructions: z.string().trim().min(1).max(16000),
  example: z.string().max(12000).default(''),
  output: z.custom<Shape>(v => validShape(v) && JSON.stringify(v).length <= 8000,
    'รองรับ JSON Schema แบบ type, properties, required, items, description และ additionalProperties แบบ boolean').optional(),
}).strict();
export type Skill = z.infer<typeof skillSchema>;
export const skillIds = z.array(z.string().min(1).max(128)).max(16)
  .refine(ids => new Set(ids).size === ids.length, 'Skill ซ้ำ');

export function checkOutput(shape: Shape, value: unknown, path = '$'): string | null {
  if (shape.type === 'array' && Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const error = checkOutput(shape.items!, item, path + '[' + index + ']');
      if (error) return error;
    }
    return null;
  }
  if (shape.type === 'object' && value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of shape.required ?? []) if (!Object.hasOwn(value, key)) return path + '.' + key + ' ขาดข้อมูล';
    for (const [key, item] of Object.entries(value)) {
      if (shape.properties && Object.hasOwn(shape.properties, key)) {
        const error = checkOutput(shape.properties[key], item, path + '.' + key);
        if (error) return error;
      } else if (shape.additionalProperties === false) return path + '.' + key + ' เกินจากที่กำหนด';
    }
    return null;
  }
  const ok = shape.type === 'integer' ? Number.isInteger(value) : shape.type === 'null' ? value === null
    : shape.type !== 'object' && typeof value === shape.type;
  return ok ? null : path + ' ต้องเป็น ' + shape.type;
}

export function skillPrompt(skill: Skill) {
  return ['## Skill · ' + skill.name, skill.instructions,
    skill.output ? 'ตอบเป็น JSON เท่านั้นตาม schema นี้\n' + JSON.stringify(skill.output) : ''].filter(Boolean).join('\n');
}

export async function linkedSkills(store: AimianStore, appId: string, ids: string[] = []) {
  if (!ids.length) return [];
  const docs = await store.listSkills(appId, ids);
  const lookup = new Map(docs.map(doc => [doc.id, doc]));
  return ids.map(id => {
    const doc = lookup.get(id);
    if (!doc || doc.appId !== appId) throw new BadRequestError('ไม่พบ Skill ในแอปนี้', 'invalid_skill');
    return doc;
  });
}

export function activeSkills(docs: SkillDoc[], text: string) {
  const command = text.trimStart().split(/\s+/, 1)[0].toLowerCase();
  return docs.filter(doc => doc.enabled && (!doc.command || doc.command.toLowerCase() === command));
}
