/**
 * חיפוש במאגר המקורות של האפליקציה — הנחיה גורפת לכל חיפוש / שאלת AI:
 * קודם מאגר המקורות (כשלים לוגיים, נושאי דת/מדע עם טיעונים ומקורות, מומחים), ורק כהשלמה ידע עולמי כללי.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { FAITH_SCIENCE_KB, findKbEntries, normalizeHe } from '../data/faithScienceKb.js';
import { LOGICAL_FALLACY_DETAILS } from '../data/logicalFallacyDetails.js';

export const KB_MARK = '[מאגר מקורות]';
const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
let EXPERTS = [];
try {
  const d = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'kbExperts.json'), 'utf8'));
  EXPERTS = Array.isArray(d) ? d : (d.experts || []);
} catch { EXPERTS = []; }

const STOP = new Set(['של', 'על', 'את', 'מה', 'זה', 'זו', 'האם', 'לא', 'כל', 'עם', 'גם', 'או', 'אם', 'כי', 'הוא', 'היא', 'יש', 'אין', 'אני', 'לי', 'מי', 'איך', 'למה', 'תסביר', 'הסבר', 'בבקשה', 'כשל', 'כשלים', 'לוגי', 'לוגיים']);
/** קיפול כתיב מלא/חסר: «פניה»=«פנייה», «לרוב»=«לרב» */
const fold = (w) => w.replace(/[וי]/g, '').replace(/ך/g, 'כ').replace(/ם/g, 'מ').replace(/ן/g, 'נ').replace(/ף/g, 'פ').replace(/ץ/g, 'צ');
const toks = (s) => normalizeHe(s).split(' ').filter(w => w.length >= 2 && !STOP.has(w)).map(fold).filter(w => w.length >= 2);

/* שם הכשל = המפתח באנגלית + המשפט הפותח של ההסבר (שם עברי ושמות נרדפים) */
const FALLACIES = Object.entries(LOGICAL_FALLACY_DETAILS).map(([key, text]) => {
  const head = String(text).split(/\s(?:היא|הוא|מתרחש|מתרחשת)\s|\.\s/)[0].slice(0, 160);
  return { key, text: String(text), nameToks: new Set(toks(`${key} ${head}`)), bodyToks: new Set(toks(text)) };
});

function matchFallacies(q, limit = 2) {
  const qt = toks(q);
  if (!qt.length) return [];
  return FALLACIES.map(f => {
    let s = 0;
    for (const w of qt) {
      if (f.nameToks.has(w)) s += 3;
      else if ([...f.nameToks].some(n => n.length >= 3 && w.length >= 3 && (n.startsWith(w) || w.startsWith(n)))) s += 2;
      else if (f.bodyToks.has(w)) s += 0.5;
    }
    return { f, s: s / Math.max(1, qt.length) };
  }).filter(x => x.s >= 1.5).sort((a, b) => b.s - a.s).slice(0, limit).map(x => x.f);
}

/* נושאי המאגר: לפי כותרות וכינויים, ואם אין — לפי חפיפת מילים בטיעונים עצמם */
function matchTopics(q, limit = 2) {
  const byName = findKbEntries(q, limit);
  if (byName.length) return byName;
  const qt = new Set(toks(q));
  if (qt.size < 2) return [];
  return FAITH_SCIENCE_KB.map(e => {
    const all = [...(e.religion?.points || []), ...(e.science?.points || [])].join(' ');
    const et = new Set(toks(all));
    let hit = 0; for (const w of qt) if (et.has(w)) hit += 1;
    return { e, s: hit / qt.size };
  }).filter(x => x.s >= 0.6).sort((a, b) => b.s - a.s).slice(0, limit).map(x => x.e);
}

function matchExperts(q, limit = 3) {
  const qt = new Set(toks(q));
  return EXPERTS.filter(x => {
    const nt = toks(x.name).filter(w => w.length >= 3);
    return nt.length && nt.some(w => qt.has(w));
  }).slice(0, limit);
}

/** בלוק טקסט של מה שנמצא במאגר המקורות עבור השאלה ('' אם אין התאמה) */
export function kbSearchContext(question) {
  const q = String(question || '').slice(0, 600);
  const parts = [];
  for (const f of matchFallacies(q)) parts.push(`כשל לוגי במאגר — ${f.key}:\n${f.text}`);
  for (const e of matchTopics(q)) {
    const side = (label, s) => s ? `${label}:\n${(s.points || []).slice(0, 8).map(p => `- ${p}`).join('\n')}${(s.sources || []).length ? `\nמקורות: ${s.sources.slice(0, 6).join(' | ')}` : ''}` : '';
    parts.push(`נושא במאגר — ${e.title}\n${side('צד הדת', e.religion)}\n${side('צד המדע והביקורת', e.science)}`);
  }
  for (const x of matchExperts(q)) parts.push(`מומחה במאגר — ${x.name} (${x.side || ''}): ${x.role || ''}${x.where ? ` · ${[].concat(x.where).join(', ')}` : ''}`);
  return parts.join('\n\n').slice(0, 9000);
}

/** הודעת system גורפת: מאגר המקורות קודם, ידע עולמי כללי רק כהשלמה */
export function kbFirstSystemMessage(question) {
  const ctx = kbSearchContext(question);
  const rule = `${KB_MARK} הנחיה גורפת: כל חיפוש או שאלה נענים קודם כל לפי מאגר המקורות של האפליקציה (כשלים לוגיים, נושאי דת ומדע, מקורות ומומחים). רק כהשלמה למאגר מוסיפים ידע עולמי כללי.
- אם השאלה היא מונח קצר או שם (למשל שם של כשל לוגי, כמו «פנייה לרוב») — זהה אותו והסבר אותו ישירות. אל תבקש הבהרה ואל תשאל «תוכל להרחיב».
- אל תמציא מקורות; צטט רק מקורות שמופיעים במאגר או שאתה בטוח בהם.`;
  return {
    role: 'system',
    content: ctx
      ? `${rule}\n\nמה שנמצא במאגר המקורות לשאלה זו (השתמש בו כבסיס התשובה):\n${ctx}`
      : `${rule}\n\nלא נמצאה התאמה ישירה במאגר המקורות לשאלה זו — ענה מהידע העולמי הכללי.`,
  };
}

/** דירוג נושאי המאגר לטענה בוויכוח: שמות/כינויים (findKbEntries) + חפיפת מילים משוקללת (מילים נדירות שוות יותר)
 *  בכל טקסט הנושא, ועוד רמז מספרי: «לפני 5700 שנה» / «6000 שנים» → גיל העולם */
let IDF = null;
function topicTokens(e) {
  const all = [e.title, ...(e.aliases || []), e.religion?.short, e.science?.short, ...(e.religion?.points || []), ...(e.science?.points || [])].join(' ');
  return new Set(toks(all));
}
function buildIdf() {
  const df = new Map();
  const sets = FAITH_SCIENCE_KB.map(e => { const s = topicTokens(e); for (const w of s) df.set(w, (df.get(w) || 0) + 1); return s; });
  const N = FAITH_SCIENCE_KB.length;
  IDF = { sets, w: (t) => Math.log((N + 1) / ((df.get(t) || 0) + 1)) };
}
/** רמזים לטענות נפוצות בוויכוח — מחזקים את הנושא הנכון כשמילה כללית כמו «אלוהים» מושכת לנושא אחר */
const CLAIM_HINTS = [
  ['maaser-blessing', /מעשר|בחנוני|מתעשר|צדקה תציל/, 22],
  ['age-of-world', /דינוזאור|שכבות (ה)?גאולוגי|פחמן.?14|תארוך (רדיו|פחמן)|שישה ימים/, 22],
  ['torah-origin', /(תור|תנ["״]?ך|חומש|ספר)[^.]{0,40}(כתב|הוכתב|ניתנ|נמסר|קיבל|מסיני|בסיני|מאלוהים|מן השמיים)|משה[^.]{0,30}(כתב|קיבל|הוריד)|מי כתב/, 10],
  ['oral-tradition', /שרשרת|מסורת|מאב לבן|אב\s.{0,12}לבנו|מדור לדור|דור לדור|רציפ|תורה שבעל פה/, 12],
  ['sinai', /מעמד הר סיני|הר סיני|טיעון (העד|הכוזרי)|כוזרי/, 4],
  ['morality-without-god', /מוסר[^.]{0,20}בלי אלוה|מוסרי[^.]{0,20}בלי|בלי אלוה[^.]{0,20}מוסר|אין מוסר/, 14],
  ['prophecies', /נבוא/, 14],
  ['age-of-world', /נראה עתיק|מראה של גיל|ברא (אותו|את העולם) מוכן|נברא[^.]{0,15}מוכן|מאובנים[^.]{0,20}(נבראו|ברא)|(ברא|נבראו)[^.]{0,25}מאובנים/, 18],
  ['miracles', /ניסים (קורים|גם היום|בימינו)|סיפורי ניסים|ניסים ש(קרו|קורים)|נס (קרה|שקרה)|ריפוי נסי/, 14],
  ['pascal', /פסקל|כדאי להאמין|מה יש להפסיד|מפסיד הכול/, 18],
  ['patriarch-ages', /מתושלח|אריכות ימים|חי\s+\d{3}\s+שנ|חיו\s+מאות\s+שנ/, 24],
  ['return-to-zion', /שיבת ציון|הקמת המדינה|קיבוץ גלויות/, 18],
  ['burden-of-proof', /להוכיח שאלוהים (לא|אינו) קיים|נטל ההוכחה|אי אפשר להפריך/, 18],
  ['human-origin', /אדם הראשון|אדם וחו|נוצר מעפר|מעפר/, 16],
  ['talmud-science', /גמרא|תלמוד|חז["״]?ל ידעו/, 12],
  ['bible-codes', /קוד(ים)? (נסתר|בתורה)|צפנים|דילוג אותיות/, 14],
  ['evolution', /אבולוצי|קוף|דרווין/, 8],
  ['flood', /מבול|תיבת נח/, 10],
  ['exodus', /יציאת מצרים|קריעת ים סוף|עשר המכות/, 18],
];
export function rankTopicsForClaim(q, limit = 2) {
  if (!IDF) buildIdf();
  const qt = [...new Set(toks(q))];
  const byName = new Map(findKbEntries(q, 3).map((e, i) => [e.id, 6 - i * 1.5]));
  const yearsHint = /(?:\d{3,}[,.]?\d*\s*(?:שנה|שנים|שנות))|(?:לפני\s+[\d,.]+)|(?:בן\s+[\d,.]+\s*שנ)|(?:ששת\s+ימי|שישה\s+ימים)/.test(q);
  const scored = FAITH_SCIENCE_KB.map((e, i) => {
    let s = byName.get(e.id) || 0;
    for (const t of qt) if (IDF.sets[i].has(t)) s += IDF.w(t);
    if (yearsHint && e.id === 'age-of-world') s += 14;
    for (const [id, re, b] of CLAIM_HINTS) if (e.id === id && re.test(q)) s += b;
    return { e, s };
  }).sort((a, b) => b.s - a.s);
  if (!scored.length || scored[0].s < 2) return [];
  const top = scored[0].s;
  return scored.filter(x => x.s >= top * 0.7).slice(0, limit).map(x => x.e);
}
