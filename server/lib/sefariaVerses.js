/**
 * פסוקים אמיתיים מהתנ״ך (Sefaria — אותו מקור שממנו האפליקציה מציגה את התנ״ך, הזוהר והקבלה),
 * כדי שתשובות דת/מדע וצ׳אט בדיקת העובדות יוכלו לצטט פסוק מדויק עם הפניה.
 * מזהה הפניות כמו «בראשית א, כז», «דברים לא, יח», «ב, ז» (המשך לאותו ספר) בשאלה ובנקודות המאגר.
 */
const BOOKS = [
  ['בראשית', 'Genesis'], ['שמות', 'Exodus'], ['ויקרא', 'Leviticus'], ['במדבר', 'Numbers'], ['דברים', 'Deuteronomy'],
  ['יהושע', 'Joshua'], ['שופטים', 'Judges'], ['שמואל א', 'I Samuel'], ['שמואל ב', 'II Samuel'],
  ['מלכים א', 'I Kings'], ['מלכים ב', 'II Kings'], ['ישעיהו', 'Isaiah'], ['ישעיה', 'Isaiah'], ['ירמיהו', 'Jeremiah'], ['ירמיה', 'Jeremiah'], ['יחזקאל', 'Ezekiel'],
  ['הושע', 'Hosea'], ['יואל', 'Joel'], ['עמוס', 'Amos'], ['עובדיה', 'Obadiah'], ['יונה', 'Jonah'], ['מיכה', 'Micah'],
  ['נחום', 'Nahum'], ['חבקוק', 'Habakkuk'], ['צפניה', 'Zephaniah'], ['חגי', 'Haggai'], ['זכריה', 'Zechariah'], ['מלאכי', 'Malachi'],
  ['תהילים', 'Psalms'], ['תהלים', 'Psalms'], ['משלי', 'Proverbs'], ['איוב', 'Job'], ['שיר השירים', 'Song of Songs'], ['רות', 'Ruth'],
  ['איכה', 'Lamentations'], ['קהלת', 'Ecclesiastes'], ['אסתר', 'Esther'], ['דניאל', 'Daniel'], ['עזרא', 'Ezra'],
  ['נחמיה', 'Nehemiah'], ['דברי הימים א', 'I Chronicles'], ['דברי הימים ב', 'II Chronicles'],
].sort((a, b) => b[0].length - a[0].length);

const GEM = { א: 1, ב: 2, ג: 3, ד: 4, ה: 5, ו: 6, ז: 7, ח: 8, ט: 9, י: 10, כ: 20, ך: 20, ל: 30, מ: 40, ם: 40, נ: 50, ן: 50, ס: 60, ע: 70, פ: 80, ף: 80, צ: 90, ץ: 90, ק: 100, ר: 200, ש: 300, ת: 400 };
function num(tok) {
  const t = String(tok || '').replace(/[״"׳']/g, '');
  if (/^\d+$/.test(t)) return Number(t);
  if (!/^[א-ת]{1,4}$/.test(t)) return 0;
  let n = 0; for (const ch of t) n += GEM[ch] || 0;
  return n;
}
const NUM = `(?:\\d{1,3}|[א-ת]{1,3}[״"׳']?[א-ת]?)`;

/** מחזיר הפניות Sefaria (ספר פרק:פסוק) מתוך טקסט — רק הפניות עם פסוק */
export function parseVerseRefs(text, max = 8) {
  const out = [];
  const s = String(text || '');
  const bookAlt = BOOKS.map(b => b[0].replace(/ /g, '\\s')).join('|');
  const re = new RegExp(`(${bookAlt})\\s+(${NUM})\\s*,\\s*(${NUM})(?:\\s*[–-]\\s*(${NUM}))?((?:\\s*;\\s*${NUM}\\s*,\\s*${NUM})*)`, 'g');
  let m;
  while ((m = re.exec(s)) && out.length < max) {
    const en = BOOKS.find(b => b[0] === m[1].replace(/\s+/g, ' '))?.[1];
    if (!en) continue;
    const push = (c, v, v2) => {
      const ch = num(c), vs = num(v), ve = v2 ? num(v2) : 0;
      if (!ch || !vs || ch > 150 || vs > 180) return;
      const ref = `${en} ${ch}:${vs}${ve > vs && ve - vs <= 4 ? `-${ve}` : ''}`;
      if (!out.includes(ref)) out.push(ref);
    };
    push(m[2], m[3], m[4]);
    /* «; ב, ז» — המשך באותו ספר */
    for (const x of String(m[5] || '').matchAll(new RegExp(`(${NUM})\\s*,\\s*(${NUM})`, 'g'))) push(x[1], x[2]);
  }
  return out.slice(0, max);
}

const CACHE = new Map();
const strip = (t) => String(t || '').replace(/<[^>]*>/g, '').replace(/&[a-z]+;/gi, ' ').replace(/[֑-ֽ֯]/g, '').replace(/\s+/g, ' ').trim();

async function fetchVerse(ref, timeoutMs = 3500) {
  if (CACHE.has(ref)) return CACHE.get(ref);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(`https://www.sefaria.org/api/texts/${encodeURIComponent(ref)}?lang=he&context=0&commentary=0`, { signal: ctrl.signal });
    if (!r.ok) return null;
    const j = await r.json();
    const he = Array.isArray(j.he) ? j.he.map(strip).join(' ') : strip(j.he);
    if (!he) return null;
    const out = { ref, heRef: j.heRef || ref, text: he.slice(0, 700) };
    if (CACHE.size > 2000) CACHE.delete(CACHE.keys().next().value);
    CACHE.set(ref, out);
    return out;
  } catch { return null; } finally { clearTimeout(timer); }
}

/** פסוקים מהשאלה עצמה ומנקודות המאגר הרלוונטיות (עד max), במקביל */
export async function versesContext(query, entries = [], side = null, max = 6) {
  const fromQuery = parseVerseRefs(query, 4);
  /* הפניות מנקודות המאגר — קודם מנקודות שמכילות יותר ממילות השאלה */
  const qWords = String(query || '').replace(/[?!.,״"׳'«»]/g, ' ').split(/\s+/).filter(w => w.length >= 3);
  const units = [];
  for (const e of entries) {
    const sides = side ? [side === 'science' ? e.science : e.religion] : [e.religion, e.science];
    for (const sd of sides) for (const t of [...sd.points, ...(sd.sources || [])]) units.push(t);
  }
  const score = (t) => qWords.filter(w => t.includes(w) || t.includes(w.slice(1))).length;
  units.sort((a, b) => score(b) - score(a));
  const kbRefs = [];
  for (const u of units) for (const r of parseVerseRefs(u, 6)) if (!kbRefs.includes(r)) kbRefs.push(r);
  const refs = [...new Set([...fromQuery, ...kbRefs])].slice(0, max);
  if (!refs.length) return [];
  return (await Promise.all(refs.map(r => fetchVerse(r)))).filter(Boolean);
}

/* חיפוש טקסט מלא ב־Sefaria (אותו מנוע שמשמש את חיפוש הזוהר והקבלה באפליקציה) */
const SEARCH_URL = 'https://www.sefaria.org/api/search-wrapper/es8';
const Q_STOP = new Set(['איפה', 'היכן', 'כתוב', 'נכתב', 'מופיע', 'בתנך', 'בתנ״ך', 'בזוהר', 'בקבלה', 'בתורה', 'מה', 'האם', 'יש', 'על', 'של', 'את', 'עם', 'לי', 'תביא', 'ציטוט', 'פסוק', 'פסוקים', 'מקור', 'ספר', 'הזוהר', 'זוהר', 'קבלה', 'הקבלה', 'אומר', 'אומרת', 'כתובה']);
async function searchTexts(query, filters, size = 3, timeoutMs = 4500) {
  const words = String(query || '').replace(/[?!.,״"׳'«»()]/g, ' ').split(/\s+/).filter(w => w.length >= 2 && !Q_STOP.has(w));
  if (!words.length) return [];
  const body = { query: words.join(' '), type: 'text', field: 'naive_lemmatizer', slop: 12, filters, filter_fields: filters.map(() => 'path'), size, source_proj: ['ref', 'heRef', 'lang', 'exact'], sort_fields: [], aggs: [] };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(SEARCH_URL, { method: 'POST', body: JSON.stringify(body), signal: ctrl.signal });
    if (!r.ok) return [];
    const j = await r.json();
    return (j?.hits?.hits || []).map(h => h._source || {}).filter(x => x.lang === 'he' && x.exact)
      .map(x => ({ ref: x.ref, heRef: x.heRef || x.ref, text: strip(x.exact).slice(0, 600) })).slice(0, size);
  } catch { return []; } finally { clearTimeout(timer); }
}

/** קטעים מהזוהר ומספרי הקבלה — רק כשהשאלה עוסקת בהם */
export async function kabbalahContext(query, entries = []) {
  const about = /זוהר|קבל[הת]|האר״י|האריז״ל|תניא|ספר יצירה|רשב״י/.test(String(query)) || entries.some(e => e.id === 'zohar-kabbalah');
  if (!about) return [];
  return searchTexts(query, ['Kabbalah', 'Chasidut/Chabad/Tanya'], 3);
}

export function versesPromptBlock(verses, kab = []) {
  const parts = [];
  if (verses?.length) parts.push(`פסוקים מהתנ״ך (נוסח מלא מ־Sefaria — אותו נוסח שבמאגר התנ״ך באפליקציה):\n${verses.map(v => `${v.heRef}: «${v.text}»`).join('\n')}`);
  if (kab?.length) parts.push(`קטעים מספרי הזוהר והקבלה (Sefaria — כמו במאגר הזוהר והקבלה באפליקציה):\n${kab.map(v => `${v.heRef}: «${v.text}»`).join('\n')}`);
  return parts.join('\n\n');
}
