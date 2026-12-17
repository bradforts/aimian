import { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, BookOpen, Check, Eye, Pencil, Plus, Sparkles, Trash2, X } from 'lucide-react';

type Section = { title: string; body: string };
const mainHeading = '## คำสั่งหลัก\n';
const separator = '\n\n## คำสั่งย่อย · ';

// Keep the API payload as readable text. Old prompts without sections stay intact.
function splitPrompt(value: string): Section[] {
  const original = [{ title: 'คำสั่งหลัก', body: value }];
  if (!value.startsWith(mainHeading) || !value.includes(separator)) return original;
  const [main, ...parts] = value.slice(mainHeading.length).split(separator);
  const sections = [{ title: 'คำสั่งหลัก', body: main }];
  for (const part of parts) {
    const end = part.indexOf('\n');
    if (end <= 0) return original;
    sections.push({ title: part.slice(0, end), body: part.slice(end + 1) });
  }
  return sections;
}

function combine(sections: Section[]) {
  if (sections.length === 1) return sections[0].body;
  return mainHeading + sections[0].body + sections.slice(1)
    .map(s => separator + s.title + '\n' + s.body).join('');
}

interface Props {
  value: string;
  sample: string;
  onCancel: () => void;
  onApply: (text: string) => void;
}

export function PromptEditor({ value, sample, onCancel, onApply }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [sections, setSections] = useState(() => splitPrompt(value));
  const [index, setIndex] = useState(0);
  const [preview, setPreview] = useState(false);
  const current = sections[index];
  const combined = combine(sections);
  const invalid = sections.findIndex((s, i) =>
    (i > 0 && (!s.title.trim() || !s.body.trim())) ||
    (sections.length > 1 && s.body.includes(separator)));

  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);

  function select(next: number) {
    setIndex(next);
    setPreview(false);
  }
  function edit(patch: Partial<Section>) {
    setSections(sections.map((s, i) => i === index ? { ...s, ...patch } : s));
  }
  function move(delta: number) {
    const next = [...sections];
    const to = index + delta;
    [next[index], next[to]] = [next[to], next[index]];
    setSections(next);
    select(to);
  }
  function remove() {
    if ((current.title || current.body) && !window.confirm('ลบหัวข้อย่อยนี้และข้อความทั้งหมดในหัวข้อหรือไม่?')) return;
    setSections(sections.filter((_, i) => i !== index));
    select(index - 1);
  }
  const iconButton = 'rounded-lg border border-slate-200 bg-white p-2 text-slate-600 hover:bg-slate-100 disabled:opacity-30';
  const field = 'w-full rounded-xl border border-slate-200 bg-white p-3 text-sm leading-7 text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500';

  return (
    <dialog ref={dialog} aria-labelledby="prompt-title" onCancel={e => { e.preventDefault(); onCancel(); }}
      className="fixed inset-0 m-auto h-[min(90dvh,760px)] w-[min(96vw,1000px)] max-w-none overflow-hidden rounded-2xl bg-white p-0 shadow-2xl backdrop:bg-slate-900/50">
      <div className="flex h-full flex-col text-slate-900">
        <header className="flex items-center justify-between gap-2 border-b border-slate-200 px-5 py-4">
          <div>
            <h2 id="prompt-title" className="font-bold">จัดการคำสั่งระบบ (System Prompt)</h2>
            <p className="mt-1 text-xs text-slate-600">ทุกหัวข้อจะรวมเป็นคำสั่งเดียวตามลำดับ และส่งให้ผู้ช่วยพร้อมกัน</p>
          </div>
          <button type="button" aria-label="ปิดตัวแก้ไข" onClick={onCancel} className={iconButton}><X size={16} /></button>
        </header>
        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          <aside className="flex shrink-0 gap-2 overflow-auto border-b border-slate-200 bg-slate-50 p-3 md:w-60 md:flex-col md:border-b-0 md:border-r">
            {sections.map((s, i) => (
              <button key={i} type="button" aria-pressed={!preview && i === index} onClick={() => select(i)}
                className={`flex max-w-56 shrink-0 items-center gap-2 rounded-xl px-3 py-2.5 text-left text-sm font-medium ${!preview && i === index ? 'bg-indigo-600 text-white' : 'text-slate-700 hover:bg-white'}`}>
                {i === 0 ? <BookOpen size={16} className="shrink-0" /> : <span className="text-xs tabular-nums">{i}.</span>}
                <span className="truncate">{s.title || 'หัวข้อใหม่'}</span>
              </button>
            ))}
            <button type="button" onClick={() => { setSections([...sections, { title: '', body: '' }]); select(sections.length); }}
              className="flex shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-xl border border-dashed border-indigo-300 bg-white px-3 py-2.5 text-sm font-semibold text-indigo-700 hover:bg-indigo-50">
              <Plus size={16} /> เพิ่มหัวข้อย่อย
            </button>
          </aside>
          <section className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-auto p-4 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-semibold">{preview ? 'ตัวอย่างคำสั่งรวม' : index ? 'หัวข้อย่อยที่ ' + index : 'คำสั่งหลัก'}</h3>
              <button type="button" onClick={() => setPreview(!preview)} className="flex items-center gap-1.5 rounded-lg bg-indigo-50 px-3 py-2 text-sm font-medium text-indigo-700">
                {preview ? <><Pencil size={15} /> กลับไปแก้ไข</> : <><Eye size={15} /> ดูคำสั่งรวม</>}
              </button>
            </div>
            {preview ? (
              <pre className="min-h-32 flex-1 overflow-auto whitespace-pre-wrap rounded-xl bg-slate-50 p-4 font-sans text-sm leading-7 [overflow-wrap:anywhere]">{combined || 'ยังไม่มีคำสั่ง'}</pre>
            ) : <>
              {index > 0 ? (
                <div className="flex flex-wrap items-center gap-2">
                  <input key={index} autoFocus aria-label="ชื่อหัวข้อ" placeholder="ชื่อหัวข้อ เช่น /plan หรือการตอบแชต" className={field + ' min-w-36 flex-1'} value={current.title} onChange={e => edit({ title: e.target.value })} />
                  <button type="button" aria-label="เลื่อนขึ้น" className={iconButton} disabled={index === 1} onClick={() => move(-1)}><ArrowUp size={16} /></button>
                  <button type="button" aria-label="เลื่อนลง" className={iconButton} disabled={index === sections.length - 1} onClick={() => move(1)}><ArrowDown size={16} /></button>
                  <button type="button" aria-label="ลบหัวข้อ" className={iconButton} onClick={remove}><Trash2 size={16} className="text-rose-600" /></button>
                </div>
              ) : (
                <button type="button" className="flex items-center gap-1 self-start text-xs font-medium text-indigo-700" onClick={() => {
                  if (!current.body || window.confirm('แทนที่คำสั่งหลักด้วยตัวอย่างหรือไม่?')) edit({ body: sample });
                }}><Sparkles size={14} /> ใส่ตัวอย่างคำสั่งหลัก</button>
              )}
              <textarea key={index} aria-label="เนื้อหาคำสั่ง" className={field + ' min-h-32 flex-1 resize-none'} value={current.body}
                onChange={e => edit({ body: e.target.value })} placeholder={index ? 'ระบุเงื่อนไขและวิธีทำงานสำหรับหัวข้อนี้' : 'กำหนดบทบาท ภาษา และกติกาที่ใช้ทุกครั้ง'} />
            </>}
            {invalid >= 0 && <button type="button" className="text-left text-xs text-amber-800 underline" onClick={() => select(invalid)}>
              {sections[invalid].body.includes(separator) ? 'โปรดใช้ปุ่มเพิ่มหัวข้อย่อยแทนบรรทัดแบ่งหัวข้อในเนื้อหา' : 'กรอกชื่อและเนื้อหาของหัวข้อย่อยที่ ' + invalid + ' ให้ครบ'}
            </button>}
          </section>
        </div>
        <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-slate-200 p-4">
          <span className="mr-auto text-xs text-slate-500">{sections.length - 1} หัวข้อย่อย · {combined.length.toLocaleString('th-TH')} ตัวอักษร</span>
          <button type="button" onClick={onCancel} className="rounded-xl border px-4 py-2 text-sm">ยกเลิก</button>
          <button type="button" disabled={invalid >= 0} onClick={() => onApply(combined)}
            className="flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-40"><Check size={16} /> ใช้คำสั่งนี้</button>
        </footer>
      </div>
    </dialog>
  );
}
