/**
 * בדיקת עובדות בזמן אמת בשיחה טלפונית אמיתית בין שני אנשים (מאמין ↔ אתאיסט).
 *
 * זרימה:
 *  1. האפליקציה שולחת POST /api/fact-call/start עם הטלפון שלי, הטלפון של הדובר מולי והצד שלי.
 *  2. השרת מחייג (Twilio) קודם אליי. כשאני עונה — TwiML מפעיל תמלול חי לשני הערוצים בנפרד
 *     (inbound = אני, outbound = הדובר מולי), מקריא לדובר השני הודעת שקיפות, ומחבר אליו.
 *  3. Twilio שולח כל משפט מתומלל ל־/api/fact-call/transcript/:id → השרת בודק עובדות (מאגר המקורות + LLM)
 *     ומשדר בזמן אמת ב־socket.io לחדר factcall:<id>. האפליקציה מציגה מסך מפוצל.
 *
 * משתני סביבה (Railway):
 *  TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER (+1..., המספר הווירטואלי)
 *  PUBLIC_BASE_URL — כתובת השרת, למשל https://oh-my-god-production.up.railway.app
 *  FACT_CALL_ALLOWED — רשימת טלפונים (מופרדים בפסיק, בפורמט +972...) שמותר להם להתחיל שיחה (הגנה מעלויות)
 *  אופציונלי: FACT_CALL_LANG (ברירת מחדל he-IL), FACT_CALL_ENGINE (google), FACT_CALL_MODEL (telephony)
 */
import { kbFirstSystemMessage } from '../lib/kbSearch.js';
import express from 'express';
import { createHmac, randomUUID } from 'crypto';
import { findKbEntries } from '../data/faithScienceKb.js';
import { versesContext, versesPromptBlock, kabbalahContext } from '../lib/sefariaVerses.js';

const SESSIONS = new Map(); // id → session
const MAX_SESSIONS = 50;
const SESSION_TTL_MS = 6 * 60 * 60 * 1000;

function cfg() {
  return {
    sid: process.env.TWILIO_ACCOUNT_SID || '',
    token: process.env.TWILIO_AUTH_TOKEN || '',
    from: process.env.TWILIO_PHONE_NUMBER || '',
    base: (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, ''),
    allowed: (process.env.FACT_CALL_ALLOWED || '').split(',').map(s => normPhone(s)).filter(Boolean),
    lang: process.env.FACT_CALL_LANG || 'he-IL',
    engine: process.env.FACT_CALL_ENGINE || 'google',
    model: process.env.FACT_CALL_MODEL || 'telephony',
  };
}

/** נרמול טלפון ישראלי ל־E.164: 050-1234567 → +972501234567 */
export function normPhone(p) {
  let s = String(p || '').replace(/[^\d+]/g, '');
  if (!s) return '';
  if (s.startsWith('00')) s = '+' + s.slice(2);
  if (s.startsWith('0')) s = '+972' + s.slice(1);
  if (!s.startsWith('+')) s = '+' + s;
  return /^\+\d{8,15}$/.test(s) ? s : '';
}

const xmlEsc = (s) => String(s).replace(/[<>&'"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));

/** אימות חתימת Twilio (X-Twilio-Signature) — מונע זיוף של בקשות ל־webhook */
function validTwilio(req, token) {
  if (!token) return false;
  const sig = req.get('X-Twilio-Signature') || '';
  const url = cfg().base + req.originalUrl;
  const params = req.body && typeof req.body === 'object' ? req.body : {};
  const data = Object.keys(params).sort().reduce((acc, k) => acc + k + params[k], url);
  const expected = createHmac('sha1', token).update(Buffer.from(data, 'utf-8')).digest('base64');
  return sig === expected;
}

async function twilioApi(path, form) {
  const { sid, token } = cfg();
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}${path}`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(form).toString(),
  });
  const json = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(json.message || `Twilio ${r.status}`), { status: r.status, code: json.code });
  return json;
}

function publicSession(s) {
  return {
    id: s.id, status: s.status, mySide: s.mySide, otherSide: s.otherSide, otherName: s.otherName,
    startedAt: s.startedAt, endedAt: s.endedAt || null,
    utterances: s.utterances,
  };
}

function prune() {
  const now = Date.now();
  for (const [id, s] of SESSIONS) if (now - s.startedAt > SESSION_TTL_MS) SESSIONS.delete(id);
  while (SESSIONS.size > MAX_SESSIONS) SESSIONS.delete(SESSIONS.keys().next().value);
}

/** בדיקת עובדות למשפט אחד, בהקשר של השיחה ובעדיפות למאגר המקורות */
async function factCheck(llm, s, utt) {
  const nameOf = (u) => (u.speaker === 'me' ? `אני (${s.mySide})` : u.speaker === 'other' ? `${s.otherName} (${s.otherSide})` : '');
  const recent = s.utterances.slice(-8).map(u => (nameOf(u) ? `${nameOf(u)}: ${u.text}` : u.text)).join('\n');
  const kb = findKbEntries(utt.text, 2) || [];
  const kbText = kb.map(e => {
    const pts = [...(e.religion?.points || []).slice(0, 4), ...(e.science?.points || []).slice(0, 4)];
    return `נושא: ${e.title}\n- ${pts.join('\n- ')}`;
  }).join('\n\n');
  const who = utt.label || nameOf(utt);
  const system = `אתה בודק עובדות הוגן ומאוזן בוויכוח קולי בין מאמין לאתאיסט. תפקידך: לזהות טעויות עובדתיות בלבד (תאריכים, מספרים, ציטוטים, שמות, עובדות מדעיות והיסטוריות, מה כתוב במקורות) — לא דעות, לא פרשנות, לא טיעונים פילוסופיים.
התמלול אוטומטי (טלפון או מיקרופון שמאזין לרמקול) ועלול להכיל שיבושי מילים — אל תחשיב שיבוש תמלול כטעות. ייתכן שזיהוי הדובר שגוי — התייחס לתוכן בלבד.
בדוק את שני הצדדים באותה מידת קפדנות.
${kbText ? `\nמאגר המקורות (עדיף עליו):\n${kbText}\n` : ''}
החזר JSON בלבד: {"factErrors":[{"quote":"המילים השגויות עצמן, מועתקות מדויק מתוך המשפט (1–6 מילים)","correction":"התיקון בלבד — 1 עד 5 מילים","explain":"הסבר מפורט: מה נכון, למה, ומקור אם ידוע (2–4 משפטים)"}],"note":"הערה קצרה אופציונלית לשיפור הדיון (למשל: טענה בלי מקור, כשל לוגי בולט) או \\"\\""}
אם אין טעויות: {"factErrors":[],"note":""}`;
  const user = `הקשר השיחה האחרון:\n${recent}\n\nהמשפט לבדיקה — של ${who}:\n«${utt.text}»`;
  try {
    const raw = await llm([{ role: 'system', content: system }, { role: 'user', content: user }], 500);
    const m = String(raw || '').match(/\{[\s\S]*\}/);
    if (!m) return { factErrors: [], note: '' };
    const parsed = JSON.parse(m[0]);
    const factErrors = (Array.isArray(parsed.factErrors) ? parsed.factErrors : [])
      .map(e => {
        const quote = String(e?.quote || '').trim().slice(0, 120);
        const explain = String(e?.explain || '').trim().slice(0, 900);
        const error = String(e?.error || quote).trim();
        return { quote, error, correction: String(e?.correction || '').trim().slice(0, 120), explain };
      })
      .filter(e => e.error || e.quote)
      .slice(0, 3);
    return { factErrors, note: String(parsed.note || '').trim().slice(0, 240) };
  } catch (e) {
    console.error('[fact-call] fact-check error', e.message);
    return { factErrors: [], note: '' };
  }
}

/**
 * @param {{ io: import('socket.io').Server, llm: (messages: any[], maxTokens: number) => Promise<string> }} deps
 */
export function createFactCallRouter({ io, llm }) {
  const router = express.Router();
  router.use(express.urlencoded({ extended: false }));

  // הצטרפות לחדר בזמן אמת
  io.on('connection', (socket) => {
    socket.on('factcall:join', (id) => {
      if (typeof id === 'string' && SESSIONS.has(id)) {
        socket.join(`factcall:${id}`);
        socket.emit('factcall:state', publicSession(SESSIONS.get(id)));
      }
    });
  });
  const emit = (s, ev, data) => io.to(`factcall:${s.id}`).emit(ev, data);

  router.get('/config', (_req, res) => {
    const c = cfg();
    res.json({ ready: Boolean(c.sid && c.token && c.from && c.base && c.allowed.length) });
  });

  router.post('/start', async (req, res) => {
    const c = cfg();
    if (!(c.sid && c.token && c.from && c.base)) return res.status(503).json({ error: 'השירות עדיין לא הוגדר בשרת (חסרים פרטי Twilio).' });
    const myPhone = normPhone(req.body?.myPhone);
    const otherPhone = normPhone(req.body?.otherPhone);
    if (!myPhone || !otherPhone) return res.status(400).json({ error: 'מספר טלפון לא תקין.' });
    if (myPhone === otherPhone) return res.status(400).json({ error: 'שני המספרים זהים.' });
    if (!c.allowed.includes(myPhone)) return res.status(403).json({ error: 'המספר שלך אינו מורשה להפעיל שיחות (FACT_CALL_ALLOWED).' });
    const mySide = req.body?.mySide === 'אתאיסט' ? 'אתאיסט' : 'מאמין';
    const otherSide = mySide === 'מאמין' ? 'אתאיסט' : 'מאמין';
    const otherName = String(req.body?.otherName || '').trim().slice(0, 30) || 'הדובר מולי';
    prune();
    const id = randomUUID();
    const s = { id, myPhone, otherPhone, mySide, otherSide, otherName, status: 'calling-me', startedAt: Date.now(), utterances: [], callSid: null };
    SESSIONS.set(id, s);
    try {
      const call = await twilioApi('/Calls.json', {
        To: myPhone,
        From: c.from,
        Url: `${c.base}/api/fact-call/twiml/${id}`,
        StatusCallback: `${c.base}/api/fact-call/status/${id}`,
        StatusCallbackEvent: 'answered completed',
      });
      s.callSid = call.sid;
      res.json({ id, session: publicSession(s) });
    } catch (e) {
      SESSIONS.delete(id);
      console.error('[fact-call] start error', e.status, e.code, e.message);
      res.status(502).json({ error: `החיוג נכשל: ${e.message}` });
    }
  });

  // TwiML לשיחה אליי: תמלול שני הערוצים + חיבור לדובר השני
  router.post('/twiml/:id', (req, res) => {
    const c = cfg();
    if (!validTwilio(req, c.token)) return res.status(403).end();
    const s = SESSIONS.get(req.params.id);
    res.type('text/xml');
    if (!s) return res.send('<Response><Say language="he-IL">השיחה לא נמצאה.</Say><Hangup/></Response>');
    s.status = 'calling-other';
    emit(s, 'factcall:state', publicSession(s));
    res.send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Start>
    <Transcription statusCallbackUrl="${xmlEsc(`${c.base}/api/fact-call/transcript/${s.id}`)}" track="both_tracks" languageCode="${xmlEsc(c.lang)}" transcriptionEngine="${xmlEsc(c.engine)}" speechModel="${xmlEsc(c.model)}" partialResults="false"/>
  </Start>
  <Say language="he-IL">מחבר אותך עכשיו. השיחה מתומללת לבדיקת עובדות.</Say>
  <Dial callerId="${xmlEsc(c.from)}" action="${xmlEsc(`${c.base}/api/fact-call/dial-done/${s.id}`)}">
    <Number url="${xmlEsc(`${c.base}/api/fact-call/whisper/${s.id}`)}">${xmlEsc(s.otherPhone)}</Number>
  </Dial>
</Response>`);
  });

  // הודעת שקיפות לדובר השני לפני החיבור
  router.post('/whisper/:id', (req, res) => {
    if (!validTwilio(req, cfg().token)) return res.status(403).end();
    const s = SESSIONS.get(req.params.id);
    if (s) { s.status = 'live'; emit(s, 'factcall:state', publicSession(s)); }
    res.type('text/xml').send('<Response><Say language="he-IL">שלום. שיחה זו מתומללת ועוברת בדיקת עובדות בזמן אמת באפליקציית אוֹ מַיי גוֹד. אם אינך מסכים, נתק עכשיו.</Say></Response>');
  });

  router.post('/dial-done/:id', (req, res) => {
    if (!validTwilio(req, cfg().token)) return res.status(403).end();
    const s = SESSIONS.get(req.params.id);
    if (s && req.body?.DialCallStatus !== 'completed') {
      s.status = 'no-answer';
      emit(s, 'factcall:state', publicSession(s));
    }
    res.type('text/xml').send('<Response><Hangup/></Response>');
  });

  router.post('/status/:id', (req, res) => {
    if (!validTwilio(req, cfg().token)) return res.status(403).end();
    const s = SESSIONS.get(req.params.id);
    if (s && req.body?.CallStatus === 'completed') {
      if (s.status !== 'no-answer') s.status = 'ended';
      s.endedAt = Date.now();
      emit(s, 'factcall:state', publicSession(s));
    } else if (s && ['busy', 'no-answer', 'failed', 'canceled'].includes(req.body?.CallStatus)) {
      s.status = 'failed';
      emit(s, 'factcall:state', publicSession(s));
    }
    res.sendStatus(204);
  });

  // כל משפט סופי מתומלל → בדיקת עובדות → שידור
  router.post('/transcript/:id', async (req, res) => {
    if (!validTwilio(req, cfg().token)) return res.status(403).end();
    res.sendStatus(204);
    const s = SESSIONS.get(req.params.id);
    const b = req.body || {};
    if (!s || b.TranscriptionEvent !== 'transcription-content' || b.Final !== 'true') return;
    let text = '';
    try { text = String(JSON.parse(b.TranscriptionData || '{}').transcript || '').trim(); } catch { /* ignore */ }
    if (!text) return;
    // inbound = מה שאני אומר לתוך הטלפון; outbound = מה שאני שומע = הדובר מולי
    const speaker = b.Track === 'inbound_track' ? 'me' : 'other';
    const utt = { id: randomUUID(), speaker, text, at: Date.now(), checking: true, factErrors: [], note: '' };
    s.utterances.push(utt);
    if (s.utterances.length > 400) s.utterances.shift();
    emit(s, 'factcall:utterance', utt);
    if (text.split(/\s+/).length < 4) { utt.checking = false; emit(s, 'factcall:checked', utt); return; }
    const { factErrors, note } = await factCheck(llm, s, utt);
    Object.assign(utt, { checking: false, factErrors, note });
    emit(s, 'factcall:checked', utt);
  });

  // האזנה רציפה מבחוץ (מכשיר שני ליד הרמקול): בדיקת עובדות למשפט בודד של «דובר 1» / «דובר 2»
  router.post('/check', express.json({ limit: '64kb' }), async (req, res) => {
    const text = String(req.body?.text || '').trim().slice(0, 1200);
    const label = String(req.body?.speaker || 'דובר').slice(0, 30);
    const recent = Array.isArray(req.body?.recent) ? req.body.recent.slice(-8) : [];
    if (text.split(/\s+/).length < 4) return res.json({ factErrors: [], note: '' });
    const s = {
      mySide: '', otherSide: '', otherName: '',
      utterances: recent.map(r => ({ speaker: 'x', text: `${String(r.speaker || '').slice(0, 30)}: ${String(r.text || '').slice(0, 600)}` })),
    };
    const out = await factCheck(llm, s, { speaker: 'x', text, label });
    res.json(out);
  });

  // צ'אט פרטי בזמן שיחה (כתיבה בלבד — הדובר מולי לא שומע ולא רואה): שאלות עובדתיות מהירות
  router.post('/ask', express.json({ limit: '64kb' }), async (req, res) => {
    const question = String(req.body?.question || '').trim().slice(0, 2000);
    if (!question) return res.status(400).json({ error: 'חסרה שאלה' });
    const history = (Array.isArray(req.body?.history) ? req.body.history : []).slice(-10)
      .map(m => ({ role: m?.role === 'assistant' ? 'assistant' : 'user', content: String(m?.text || '').slice(0, 1500) }))
      .filter(m => m.content);
    const recent = (Array.isArray(req.body?.recent) ? req.body.recent : []).slice(-10)
      .map(r => `${String(r?.speaker || '').slice(0, 30)}: ${String(r?.text || '').slice(0, 500)}`).join('\n');
    const kb = findKbEntries(question, 2) || [];
    const [verses, kab] = await Promise.all([versesContext(question, kb, null, 4), kabbalahContext(question, kb)]);
    const kbText = kb.map(e => {
      const pts = [...(e.religion?.points || []).slice(0, 4), ...(e.science?.points || []).slice(0, 4)];
      return `נושא: ${e.title}\n- ${pts.join('\n- ')}`;
    }).join('\n\n');
    const system = `אתה עוזר אישי ושקט של המשתמש בזמן שיחה טלפונית/ויכוח חי (מאמין ↔ אתאיסט). המשתמש כותב לך שאלות בזמן אמת כדי לדייק טענות — הצד השני לא רואה את הצ'אט.
השב בעברית, קצר ותכליתי: התשובה הישירה במשפט הראשון (שם, תאריך, מספר, מקור), ואחריה לכל היותר 2–3 משפטים של הקשר או נקודה שאפשר להשתמש בה בוויכוח. בלי markdown (#, **). אם אינך בטוח — אמור זאת במפורש.
${kbText ? `\nמאגר המקורות (עדיף עליו כשרלוונטי):\n${kbText}\n` : ''}${verses.length || kab.length ? `\n${versesPromptBlock(verses, kab)}\nכשנשאלים «איפה כתוב» — צטט מכאן פסוק מדויק עם ההפניה; אל תצטט פסוק שאינו כאן.\n` : ''}${recent ? `\nמה נאמר לאחרונה בשיחה (תמלול אוטומטי, ייתכנו שיבושים):\n${recent}\n` : ''}`;
    try {
      const answer = String(await llm([{ role: 'system', content: system }, kbFirstSystemMessage(question), ...history, { role: 'user', content: question }], 700) || '').trim();
      if (!answer) return res.status(502).json({ error: 'לא התקבלה תשובה' });
      res.json({ answer });
    } catch (e) {
      console.error('[fact-call] ask error', e.message);
      res.status(503).json({ error: 'שירות ה־AI לא זמין כרגע' });
    }
  });

  router.get('/:id', (req, res) => {
    const s = SESSIONS.get(req.params.id);
    if (!s) return res.status(404).json({ error: 'not found' });
    res.json(publicSession(s));
  });

  router.post('/:id/end', async (req, res) => {
    const s = SESSIONS.get(req.params.id);
    if (!s) return res.status(404).json({ error: 'not found' });
    try { if (s.callSid) await twilioApi(`/Calls/${s.callSid}.json`, { Status: 'completed' }); } catch (e) { console.error('[fact-call] hangup', e.message); }
    s.status = 'ended'; s.endedAt = Date.now();
    emit(s, 'factcall:state', publicSession(s));
    res.json({ ok: true });
  });

  return router;
}
