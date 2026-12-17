import { useEffect, useRef, useState } from 'react';
import { Blocks, Download, FlaskConical, Pencil, Play, Plus, Save, Search, Trash2, Upload } from 'lucide-react';
import { parseDocument, stringify } from 'yaml';
import { apiFetch, listAssistants, listProviders, listSkills, type AssistantItem, type ProviderItem, type SkillInput, type SkillItem } from '../lib/api';
import { useToast } from '../components/Toast';

const field = 'block w-full min-w-0 rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm font-normal text-slate-900 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-100';
const btn = 'inline-flex items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm font-medium hover:bg-slate-50 disabled:opacity-50';
const primary = 'inline-flex items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50';
const label = 'flex min-w-0 flex-col gap-1.5 text-sm font-semibold text-slate-700';
const blank = (appId = ''): SkillInput => ({
  name: '', description: '', instructions: '', appId, version: '1.0.0', enabled: true, command: '', example: '',
});
const template = (appId: string): SkillInput => ({
  ...blank(appId), name: 'แยกหัวข้อสนทนา', description: 'แยกนัดหมาย ความคืบหน้า และงานใหม่จากแชตกลุ่ม',
  command: '/plan',
  instructions: 'จัดกลุ่มข้อความตามเรื่องแม้มีเรื่องอื่นแทรก สรุปแต่ละเรื่องพร้อมสถานะล่าสุด แยกผู้เสนอตัวออกจากผู้ได้รับมอบหมาย ห้ามนำเวลานัดไปใช้เป็นกำหนดส่งงาน หากไม่ทราบเวลาให้ระบุว่าไม่ระบุเวลา',
  example: '/plan\nเอ: เย็นนี้หมูกระทะไหม\nบี: ไปกินสิ\nเอ: งานตรวจข้อมูลเสร็จหรือยัง\nบี: เสร็จแล้ว\nเอ: ใครจะทำระบบเข้าเรียนออนไลน์\nบี: ผมทำเอง\nเอ: 5 โมงกินหมูกระทะกัน',
  output: { type: 'object', required: ['topics'], properties: {
    topics: { type: 'array', items: { type: 'object', required: ['title', 'summary'], properties: {
      title: { type: 'string' }, summary: { type: 'string' },
    } } },
  } },
});
function definition(item: SkillItem): SkillInput {
  const { id, createdAt, updatedAt, ...skill } = item;
  return skill;
}
const errorText = (e: unknown) => e instanceof Error ? e.message : 'ดำเนินการไม่สำเร็จ';
const json = (value: unknown) => JSON.stringify(value, null, 2);

export function SkillsPage() {
  const toast = useToast();
  const upload = useRef<HTMLInputElement>(null);
  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [assistants, setAssistants] = useState<AssistantItem[]>([]);
  const [providers, setProviders] = useState<ProviderItem[]>([]);
  const [id, setId] = useState('');
  const [draft, setDraft] = useState<SkillInput>(blank);
  const [schema, setSchema] = useState('');
  const [test, setTest] = useState('');
  const [result, setResult] = useState<{ content: string; error: string | null } | null>(null);
  const [provider, setProvider] = useState('');
  const [play, setPlay] = useState(false);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [dirty, setDirty] = useState(false);
  const linked = assistants.filter(a => a.skillIds?.includes(id));
  const appIds = [...new Set([...assistants, ...skills].map(s => s.appId))];
  const filtered = skills.filter(s => [s.appId,s.name,s.command,s.description].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  const selectedProvider = providers.find(p => p.id === provider);

  function open(skill: SkillInput, key = '', unsaved = false) {
    setId(key);
    setDraft(skill);
    setSchema(skill.output ? json(skill.output) : '');
    setTest(skill.example);
    setResult(null);
    setError('');
    setDirty(unsaved);
    setPlay(false);
  }
  function canLeave() {
    return !dirty || window.confirm('ทิ้งการแก้ไขที่ยังไม่ได้บันทึกหรือไม่?');
  }
  useEffect(() => {
    let active = true;
    Promise.all([listSkills(), listAssistants()]).then(([s,a]) => {
      if (!active) return;
      setSkills(s.skills);
      setAssistants(a.assistants);
      const first = s.skills[0];
      if (first) open(definition(first), first.id);
      else open(blank(a.assistants[0]?.appId));
    }).catch(e => { if (active) setError(errorText(e)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (!play) return;
    let active = true;
    setProviders([]);
    listProviders({ appId: draft.appId.trim() || undefined }).then(data => {
      if (!active) return;
      const chat = data.providers.filter(p => p.role === 'chat');
      setProviders(chat);
      setProvider(last => chat.find(p => p.id === last)?.id ?? chat.find(p => p.isDefault)?.id ?? chat[0]?.id ?? '');
    }).catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [play, draft.appId]);
  function edit(patch: Partial<SkillInput>) {
    setDraft(old => ({ ...old, ...patch }));
    setDirty(true);
    setError('');
    setResult(null);
  }
  function readDraft() {
    let output;
    try { output = schema.trim() ? JSON.parse(schema) : undefined; }
    catch { throw new Error('Output Schema ต้องเป็น JSON ที่ถูกต้อง'); }
    if (!draft.name.trim() || !draft.instructions.trim() || !draft.appId.trim()) throw new Error('กรอกชื่อ App ID และคำสั่งก่อนดำเนินการ');
    if (draft.command && !/^\/[a-zA-Z0-9_-]{1,48}$/.test(draft.command.trim())) throw new Error('ใช้คำสั่งรูปแบบ /plan หรือเว้นว่าง');
    return { ...draft, output };
  }
  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await action(); } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  async function save() {
    const body = readDraft();
    if (linked.length && !window.confirm('การบันทึกนี้มีผลกับ ' + linked.map(a=>a.name).join(', ') + ' ทันที ยืนยันหรือไม่?')) return;
    const item = await apiFetch<SkillItem>(id ? '/v1/skills/' + encodeURIComponent(id) : '/v1/skills',
      { method: id ? 'PUT' : 'POST', body });
    setSkills(prev => id ? prev.map(s => s.id === id ? item : s) : [...prev, item]);
    open(definition(item), item.id);
    setQuery('');
    toast.success('บันทึก Skill แล้ว', item.name);
  }
  async function remove() {
    if (!id || !window.confirm('ลบ Skill “' + draft.name + '” หรือไม่?')) return;
    await apiFetch('/v1/skills/' + encodeURIComponent(id), { method: 'DELETE' });
    setSkills(prev => prev.filter(s => s.id !== id));
    open(blank(draft.appId));
    toast.success('ลบ Skill แล้ว');
  }
  async function importFile(file: File) {
    if (!canLeave()) return;
    if (file.size > 128 * 1024) throw new Error('เลือกไฟล์ขนาดไม่เกิน 128 KB');
    const doc = parseDocument(await file.text(), { schema: 'core' });
    if (doc.errors.length || doc.warnings.length) throw new Error('ตรวจรูปแบบ YAML หรือ JSON อีกครั้ง');
    const body = doc.toJS({ maxAliasCount: 0 });
    const skill = await apiFetch<SkillInput>('/v1/skills/validate', { method: 'POST', body });
    open(skill, '', true);
    toast.success('นำเข้าเป็นฉบับร่างแล้ว', 'ตรวจ App ID ก่อนบันทึก');
  }
  async function download(type: 'json' | 'yaml') {
    const skill = await apiFetch<SkillInput>('/v1/skills/validate', { method: 'POST', body: readDraft() });
    const blob = new Blob([type === 'json' ? json(skill) : stringify(skill)], { type: 'application/' + type });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = skill.name.replace(/[^\p{L}\p{M}\d_-]/gu, '_') + '.' + type;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
  async function run() {
    setResult(null);
    const reply = await apiFetch<{content: string; error: string | null}>('/v1/skills/test', {
      method: 'POST', body: { skill: readDraft(), providerId: provider, input: test },
    });
    setResult(reply);
  }
  if (loading) return <p role="status">กำลังโหลด Skills…</p>;
  return <div className="space-y-5 text-slate-900">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div><h2 className="text-xl font-bold">คลัง Skills</h2>
        <p className="mt-1 text-sm text-slate-500">สร้างและทดลองคำสั่ง แล้วเลือกใช้ในหน้า <a href="/assistants" onClick={e => { if (!canLeave()) e.preventDefault(); }} className="font-semibold text-indigo-700 underline">ผู้ช่วย</a></p>
      </div>
      <div className="flex flex-wrap gap-2">
        <input ref={upload} hidden type="file" accept=".yaml,.yml,.json" onChange={e => {
          const file = e.target.files?.[0]; e.target.value = ''; if (file) void perform(() => importFile(file));
        }} />
        <button disabled={busy} className={btn} onClick={() => upload.current?.click()}><Upload size={16}/> นำเข้า YAML / JSON</button>
        <button disabled={busy} className={primary} onClick={() => { if (canLeave()) open(blank(draft.appId)); }}><Plus size={16}/> สร้าง Skill</button>
      </div>
    </div>
    <div className="grid items-start gap-4 lg:grid-cols-[17rem_minmax(0,1fr)]">
      <aside className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="flex items-center justify-between text-sm font-semibold">Skills ทั้งหมด <span className="rounded-full bg-slate-100 px-2">{skills.length}</span></div>
        <label className="relative block"><Search size={16} className="absolute left-3 top-3 text-slate-400"/>
          <input aria-label="ค้นหา Skill" className={field + ' pl-9'} value={query} onChange={e=>setQuery(e.target.value)} placeholder="ค้นหาชื่อหรือ App ID"/></label>
        <div className="max-h-56 space-y-1 overflow-auto lg:max-h-[55vh]">
          {filtered.map(s => <button key={s.id} disabled={busy} aria-pressed={s.id === id}
            onClick={() => { if (s.id !== id && canLeave()) open(definition(s),s.id); }}
            className={'block w-full rounded-xl border p-3 text-left ' + (s.id === id ? 'border-indigo-200 bg-indigo-50' : 'border-transparent hover:bg-slate-50')}>
            <span className="block truncate text-sm font-semibold">{s.name}</span>
            <span className="mt-1 flex justify-between gap-1 text-xs text-slate-600"><span className="truncate">{s.appId}</span><span className="shrink-0">{s.enabled ? s.command || 'ทุกข้อความ' : 'ปิดอยู่'}</span></span>
          </button>)}
          {!filtered.length && <p className="py-3 text-center text-sm text-slate-500">{skills.length ? 'ไม่พบ Skill' : 'ยังไม่มี Skill ที่บันทึกไว้'}</p>}
        </div>
        <button disabled={busy} className="flex w-full items-start gap-2 rounded-xl bg-indigo-50 p-3 text-left text-sm text-indigo-800 hover:bg-indigo-100" onClick={()=>{if(canLeave())open(template(draft.appId),'',true);}}>
          <Blocks className="mt-0.5 shrink-0" size={18}/><span><b>ลองใช้ตัวอย่าง</b><br/>แยกหัวข้อสนทนา</span>
        </button>
      </aside>
      <fieldset disabled={busy} className="min-w-0 rounded-2xl border border-slate-200 bg-white shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 p-4">
          <div className="flex rounded-xl bg-slate-100 p-1">
            {[false,true].map(t => <button key={String(t)} aria-pressed={play===t} onClick={()=>{setPlay(t);setError('');}}
              className={'flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-semibold '+(play===t?'bg-white text-indigo-700 shadow-sm':'text-slate-600')}>
              {t?<><FlaskConical size={16}/> Playground</>:<><Pencil size={16}/> แก้ไข Skill</>}</button>)}
          </div>
          <div className="flex items-center gap-2">
            {dirty && <span className="text-xs text-amber-700">ยังไม่บันทึก</span>}
            <button className={primary} onClick={()=>void perform(save)}><Save size={16}/> บันทึก Skill</button>
          </div>
        </div>
        {error && <p role="alert" className="mx-5 mt-4 break-words rounded-xl bg-rose-50 p-3 text-sm text-rose-800">{error}</p>}
        {busy && <p role="status" className="px-5 pt-3 text-sm text-indigo-700">กำลังดำเนินการ…</p>}
        {!play ? <div className="space-y-4 p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-bold">{id ? 'แก้ไขความสามารถ' : 'ความสามารถใหม่'}</h3>
            <label className="flex items-center gap-2 text-sm font-medium"><input type="checkbox" className="accent-indigo-600" checked={draft.enabled} onChange={e=>edit({enabled:e.target.checked})}/> เปิดใช้งาน</label>
          </div>
          <div className="grid gap-3 sm:grid-cols-[2fr_1fr_1fr]">
            <label className={label}>ชื่อ Skill<input className={field} value={draft.name} placeholder="เช่น แยกหัวข้อ" onChange={e=>edit({name:e.target.value})}/></label>
            <label className={label}>App ID<input className={field} disabled={!!id} list="skill-apps" value={draft.appId} onChange={e=>edit({appId:e.target.value})}/></label>
            <datalist id="skill-apps">{appIds.map(a=><option key={a} value={a}/>)}</datalist>
            <label className={label}>เวอร์ชัน<input className={field} value={draft.version} onChange={e=>edit({version:e.target.value})}/></label>
          </div>
          <label className={label}>คำอธิบาย<input className={field} value={draft.description} onChange={e=>edit({description:e.target.value})}/></label>
          <label className={label}>คำสั่งเริ่มต้น<input className={field} placeholder="/plan" value={draft.command} onChange={e=>edit({command:e.target.value})}/>
            <span className="text-xs font-normal text-slate-500">เว้นว่างเพื่อใช้ทุกข้อความ หรือระบุคำแรกที่ Aimian จะได้รับ เช่น /plan</span></label>
          <label className={label}>คำสั่งสำหรับ AI<textarea rows={6} className={field} value={draft.instructions} placeholder="กำหนดวิธีวิเคราะห์และรูปแบบคำตอบ" onChange={e=>edit({instructions:e.target.value})}/></label>
          <label className={label}>ข้อความตัวอย่าง<textarea rows={3} className={field} value={draft.example} onChange={e=>{edit({example:e.target.value});setTest(e.target.value);}}/></label>
          <details className="rounded-xl border p-3" open={!!schema || undefined}>
            <summary className="cursor-pointer text-sm font-semibold">Output Schema · ไม่บังคับ</summary>
            <p className="my-2 text-xs leading-relaxed text-slate-500">กำหนด JSON ด้วย type, properties, required, items, description และ additionalProperties แบบ boolean เพื่อตรวจผลใน Playground</p>
            <textarea aria-label="Output Schema" rows={7} className={field+' font-mono'} value={schema} onChange={e=>{setSchema(e.target.value);edit({});}}/>
          </details>
          <p className="text-xs leading-relaxed text-slate-600">ใช้โมเดล ความจำ และสิทธิ์ MCP ของผู้ช่วยที่ผูกไว้ · {linked.length ? 'ใช้อยู่กับ '+linked.map(a=>a.name).join(', ') : 'ยังไม่ได้ผูกกับผู้ช่วย'}</p>
        </div> : <div className="space-y-4 p-5">
          <h3 className="break-words text-lg font-semibold">{draft.name || 'ทดลอง Skill'}</h3>
          <p className="rounded-xl bg-indigo-50 p-3 text-sm leading-relaxed text-indigo-900">ทดลองฉบับร่างโดยตรงแม้ปิดอยู่หรือไม่มีคำสั่งนำหน้า ข้อความจะส่งไปยังโมเดลที่เลือก โดยไม่เรียก MCP หรือใช้ประวัติแชต</p>
          <label className={label}>โมเดลทดสอบ<select className={field} value={provider} onChange={e=>{setProvider(e.target.value);setResult(null);}}>
            {!providers.length && <option value="">ไม่มีโมเดลแชตสำหรับแอปนี้</option>}
            {providers.map(p=><option key={p.id} value={p.id}>{p.name} · {p.defaultModel}</option>)}
          </select></label>
          <label className={label}>ข้อความทดสอบ<textarea rows={7} className={field} value={test} onChange={e=>{setTest(e.target.value);setResult(null);}}/></label>
          <button className={primary} disabled={!selectedProvider || !test.trim()} onClick={()=>void perform(run)}><Play size={16}/> ทดลอง Skill</button>
          {result && <div aria-live="polite" className="space-y-2">
            <p className={result.error?'text-rose-700':'text-emerald-700'}>{result.error || (schema.trim()?'ผลลัพธ์ตรงตาม Schema':'ผลลัพธ์')}</p>
            <pre className="whitespace-pre-wrap rounded-xl bg-slate-900 p-4 text-sm leading-relaxed text-slate-100 [overflow-wrap:anywhere]">{result.content || 'ไม่มีข้อความตอบกลับ'}</pre>
          </div>}
        </div>}
        <div className="flex flex-wrap items-center gap-2 border-t p-4">
          {(['yaml','json'] as const).map(t=><button key={t} className={btn} onClick={()=>void perform(()=>download(t))}><Download size={15}/>{t.toUpperCase()}</button>)}
          {id && <button disabled={!!linked.length} title={linked.length?'นำออกจากผู้ช่วยก่อนลบ':'ลบ Skill'} className={btn+' ml-auto text-rose-700'} onClick={()=>void perform(remove)}><Trash2 size={16}/> ลบ Skill</button>}
        </div>
      </fieldset>
    </div>
  </div>;
}
