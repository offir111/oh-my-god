/**
 * מאגר "מקורות" כמקור המידע הראשון של כל ה־AI באפליקציה.
 * לפני כל קריאה ל־AI (Groq או Claude) מחפשים במאגר (data/faithScienceKb.js) נושא שמתאים להודעה האחרונה של המשתמש;
 * אם נמצא — מצרפים אותו כהודעת system, כדי שה־AI יסתמך עליו לפני הידע הכללי שלו (וידע מהרשת בא רק אחריו).
 * קריאה שכבר מכילה את המאגר (למשל /api/faith-science) או שאינה צריכה אותו — מעבירה skipKb: true.
 */
import { findKbEntries } from '../data/faithScienceKb.js';

const MARK = '[מאגר מקורות]';

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(p => (typeof p === 'string' ? p : p?.text || '')).join(' ');
  return '';
}

function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') return textOf(messages[i].content).trim();
  }
  return '';
}

function sideText(label, s) {
  return [
    `${label}: ${s.short}`,
    ...s.points.slice(0, 4).map(p => `- ${p}`),
    `מקורות (${label}): ${s.sources.slice(0, 4).join('; ')}`,
  ].join('\n');
}

/** מחזיר עותק של messages עם הקשר מהמאגר (אם נמצא נושא מתאים); אחרת את messages כמו שהם */
export function injectKbContext(messages) {
  try {
    if (!Array.isArray(messages) || !messages.length) return messages;
    if (messages.some(m => textOf(m?.content).includes(MARK))) return messages;
    const q = lastUserText(messages);
    if (q.length < 2) return messages;
    const [entry] = findKbEntries(q.slice(-600), 1);
    if (!entry) return messages;
    const block = [
      `${MARK} זהו מקור המידע הראשון של האפליקציה (מאגר דת / מדע, כולל מקורות ישראליים).`,
      'אם הנושא שלמטה קשור לשיחה — הסתמך עליו לפני כל ידע כללי או מידע מהרשת, אל תסתור אותו ואל תמציא מקורות שאינם בו; מקורות ישראליים שבו — הזכר בשמם כשזה טבעי.',
      'אם הנושא אינו קשור לשיחה — התעלם ממנו לחלוטין. שמור על הדמות, הסגנון והאורך שהוגדרו לך.',
      `נושא: ${entry.title}`,
      sideText('עמדת הדת', entry.religion),
      sideText('עמדת המדע', entry.science),
    ].join('\n');
    const kbMsg = { role: 'system', content: block };
    const firstNonSystem = messages.findIndex(m => m?.role !== 'system');
    const at = firstNonSystem === -1 ? messages.length : firstNonSystem;
    return [...messages.slice(0, at), kbMsg, ...messages.slice(at)];
  } catch {
    return messages;
  }
}

/** params של Groq/Claude: מצרף את המאגר אלא אם skipKb, ומסיר את skipKb לפני השליחה */
export function withKb(params) {
  if (!params || typeof params !== 'object') return params;
  const { skipKb, ...rest } = params;
  if (skipKb || !Array.isArray(rest.messages)) return rest;
  return { ...rest, messages: injectKbContext(rest.messages) };
}
