/**
 * Claude (Anthropic) — "המוח" של הדמויות כשיש ANTHROPIC_API_KEY ב־Railway.
 * בלי מפתח (או בתקלה) — הקוד ממשיך לעבוד עם Groq כמו קודם.
 * עובד ישירות מול ה־API (fetch) — בלי תלות חדשה.
 */
import { injectKbContext } from './kbContext.js';

const API = 'https://api.anthropic.com/v1/messages';
export const CLAUDE_MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-5-5';
export const claudeEnabled = () => !!process.env.ANTHROPIC_API_KEY;

/** הודעות בסגנון OpenAI → Anthropic: system נפרד, תפקידים מתחלפים, מתחיל ומסתיים ב־user */
function normalize(messages) {
  let system = '';
  const out = [];
  for (const m of messages || []) {
    if (m.role === 'system') { system += (system ? '\n\n' : '') + String(m.content || ''); continue; }
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const content = String(m.content || '').trim() || '…';
    if (out.length && out[out.length - 1].role === role) out[out.length - 1].content += '\n\n' + content;
    else out.push({ role, content });
  }
  if (!out.length || out[0].role !== 'user') out.unshift({ role: 'user', content: 'שלום' });
  if (out[out.length - 1].role !== 'user') {
    out.push({ role: 'user', content: '(המשך את השיחה באופן טבעי והתייחס גם להודעות האחרונות של בן השיח.)' });
  }
  return { system, messages: out };
}

function headers() {
  return {
    'x-api-key': process.env.ANTHROPIC_API_KEY,
    'anthropic-version': '2023-06-01',
    'content-type': 'application/json',
  };
}

export async function claudeComplete({ messages, max_tokens = 600, skipKb = false }) {
  const { system, messages: msgs } = normalize(skipKb ? messages : injectKbContext(messages));
  const r = await fetch(API, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ model: CLAUDE_MODEL, max_tokens, system, messages: msgs }),
  });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    const e = new Error(`claude ${r.status}: ${t.slice(0, 300)}`);
    e.status = r.status;
    throw e;
  }
  const j = await r.json();
  return (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim();
}

/** הזרמה: מחזיר את הטקסט בחלקים (async generator) */
export async function* claudeStream({ messages, max_tokens = 600, skipKb = false }) {
  const { system, messages: msgs } = normalize(skipKb ? messages : injectKbContext(messages));
  const r = await fetch(API, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ model: CLAUDE_MODEL, max_tokens, system, messages: msgs, stream: true }),
  });
  if (!r.ok || !r.body) {
    const t = await r.text().catch(() => '');
    const e = new Error(`claude stream ${r.status}: ${t.slice(0, 300)}`);
    e.status = r.status;
    throw e;
  }
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      let ev;
      try { ev = JSON.parse(line.slice(5).trim()); } catch { continue; }
      if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) yield ev.delta.text;
      if (ev.type === 'error') throw new Error(`claude stream error: ${ev.error?.message || 'unknown'}`);
      if (ev.type === 'message_stop') return;
    }
  }
}
