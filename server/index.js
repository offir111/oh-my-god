import 'dotenv/config';
import { createHmac } from 'crypto';

// Catch and log any unhandled errors so they appear in Railway logs
process.on('uncaughtException', (err) => {
  console.error('[FATAL] uncaughtException:', err.stack || err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[FATAL] unhandledRejection:', reason);
});

console.log('[boot] starting server v8...');
console.log('[boot] node version:', process.version);
console.log('[boot] cwd:', process.cwd());
console.log('[boot] PORT env:', process.env.PORT);
console.log('[boot] ElevenLabs configured:', !!process.env.ELEVENLABS_API_KEY);

import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import cors from 'cors';
import {
  loadSnapshot,
  saveSnapshot,
  store,
  registerUser,
  getRegisteredStats,
  normalizeUsername,
  getBlogFeedModerationPayload,
  getBlogAuthorNoticePayload,
  purgeRetiredVirtualUsers,
} from './store/memory.js';
import { registerMatchmaking } from './socket/matchmaking.js';
import { registerDebate } from './socket/debate.js';
import { registerSpectator } from './socket/spectator.js';
import { registerFaithChat } from './socket/faithChat.js';
import debatesRouter from './routes/debates.js';
import leaderboardRouter from './routes/leaderboard.js';
import adminRouter from './routes/admin.js';
import virtualFeedRouter from './routes/virtualFeed.js';
import { createFactCallRouter } from './routes/factCall.js';
import { versesContext, versesPromptBlock, kabbalahContext } from './lib/sefariaVerses.js';
import { startFeedScheduler } from './lib/feedScheduler.js';
import { VIRTUAL_USERS } from './data/virtualUsers.js';
import { getAIResponse } from './ai/claudeOpponent.js';
import { claudeEnabled, claudeComplete, CLAUDE_MODEL } from './lib/claudeChat.js';
import Groq from 'groq-sdk';
import { chatCompletionWithFallback, groqErrorForClient, adaptParamsForModel } from './lib/groqChat.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { FAITH_SCIENCE_KB, findKbEntries } from './data/faithScienceKb.js';
import { kbFirstSystemMessage, rankTopicsForClaim } from './lib/kbSearch.js';
import { injectKbContext } from './lib/kbContext.js';

function groqForApiRoutes() {
  return new Groq({
    apiKey: process.env.GROQ_API_KEY,
    timeout: 120_000,
    maxRetries: 2,
  });
}

const app = express();
const httpServer = createServer(app);

const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',')
  : ['http://localhost:5173', 'http://localhost:3000'];

const io = new Server(httpServer, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  maxHttpBufferSize: 10e6, // 10 MB for audio blobs
});

app.use(cors({ origin: '*' }));
app.use(express.json());

app.use('/api/debates', debatesRouter);
app.use('/api/leaderboard', leaderboardRouter);
app.use('/api/admin', adminRouter);
app.use('/api/virtual-feed', virtualFeedRouter);
// בדיקת עובדות בזמן אמת בשיחה טלפונית אמיתית (Twilio) — מאמין ↔ אתאיסט
app.use('/api/fact-call', createFactCallRouter({
  io,
  llm: async (messages, maxTokens) => {
    if (claudeEnabled()) {
      try { const t = await claudeComplete({ messages, max_tokens: maxTokens }); if (t) return t; }
      catch (e) { console.error('[fact-call] claude error — falling back to Groq:', e.message); }
    }
    const r = await chatCompletionWithFallback(groqForApiRoutes(), { max_tokens: maxTokens, messages }, 'fact-call');
    return r.choices?.[0]?.message?.content || '';
  },
}));
// /api/virtual-users/:username and /api/virtual-users are served from the same router
app.use('/api', virtualFeedRouter);

app.get('/api/health', (_, res) =>
  res.json({ ok: true, provider: 'groq', version: 8, tts: !!process.env.OPENAI_API_KEY, elevenlabs: !!process.env.ELEVENLABS_API_KEY }));

// Quick TTS connectivity check — returns JSON (not audio) for easy browser testing
app.get('/api/tts-check', async (_req, res) => {
  const key = process.env.OPENAI_API_KEY;
  if (!key) return res.json({ ok: false, reason: 'no OPENAI_API_KEY' });
  try {
    const r = await fetch('https://api.openai.com/v1/models', {
      headers: { 'Authorization': `Bearer ${key}` },
    });
    if (!r.ok) return res.json({ ok: false, status: r.status });
    return res.json({ ok: true, provider: 'openai-tts-1-hd' });
  } catch (e) {
    return res.json({ ok: false, reason: e.message });
  }
});

/** כללי הסתרה לבלוג הציבורי (ללא אימות — רשימות מזהים בלבד) */
app.get('/api/blog-feed-moderation', (_req, res) => {
  res.json(getBlogFeedModerationPayload());
});

/** התראת מודרציה לכותב — ללא אימות (רק טקסט + חותמת זמן) */
app.get('/api/blog-author-notice/:username', (req, res) => {
  const norm = normalizeUsername(req.params.username || '');
  if (!norm || norm.length < 2 || norm.length > 64) {
    return res.json({ text: '', ts: 0 });
  }
  res.json(getBlogAuthorNoticePayload(norm));
});

// Radio stream proxy — pipes audio from radio station to browser (solves CORS/ICY issues)
app.get('/api/radio-proxy', async (req, res) => {
  const raw = String(req.query.url || '').trim();
  if (!raw.startsWith('http://') && !raw.startsWith('https://')) {
    return res.status(400).json({ error: 'invalid url' });
  }
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20_000);
    req.on('close', () => { clearTimeout(timeout); controller.abort(); });

    const upstream = await fetch(raw, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
        'Icy-MetaData': '0',
        'Accept': 'audio/mpeg, audio/aac, audio/ogg, audio/*;q=0.9, */*;q=0.1',
        'Connection': 'keep-alive',
      },
    });

    clearTimeout(timeout);

    if (!upstream.ok && upstream.status !== 200) {
      return res.status(502).json({ error: `upstream ${upstream.status}` });
    }

    const ct = upstream.headers.get('content-type') || 'audio/mpeg';
    res.setHeader('Content-Type', ct);
    res.setHeader('Cache-Control', 'no-cache, no-store');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Transfer-Encoding', 'chunked');
    res.status(upstream.status);

    const reader = upstream.body.getReader();
    const pump = async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done || res.destroyed) break;
          if (!res.write(Buffer.from(value))) {
            await new Promise(r => res.once('drain', r));
          }
        }
      } catch { /* client disconnected */ }
      if (!res.destroyed) res.end();
    };
    pump();
  } catch (e) {
    if (!res.headersSent) res.status(502).json({ error: 'stream unavailable' });
  }
});

// HLS TV proxy — fetches M3U8 manifests and rewrites segment URLs through proxy, pipes TS segments
app.get('/api/tv-proxy', async (req, res) => {
  const raw = String(req.query.url || '').trim();
  if (!raw.startsWith('http://') && !raw.startsWith('https://')) {
    return res.status(400).json({ error: 'invalid url' });
  }
  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), 20_000);
  req.on('close', () => { clearTimeout(timeout); ctrl.abort(); });
  try {
    const isMako = raw.includes('mako') || raw.includes('n12.co.il');
    const referer = isMako ? 'https://www.n12.co.il/' : new URL(raw).origin + '/';
    const origin  = isMako ? 'https://www.n12.co.il'  : new URL(raw).origin;
    const upstream = await fetch(raw, {
      signal: ctrl.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120 Safari/537.36',
        'Accept': '*/*',
        'Referer': referer,
        'Origin': origin,
      },
    });
    clearTimeout(timeout);
    if (!upstream.ok) return res.status(upstream.status).end();

    const ct = upstream.headers.get('content-type') || '';
    const isPlaylist = raw.includes('.m3u8') || ct.includes('mpegurl') || ct.includes('x-mpegURL');

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-cache, no-store');

    if (isPlaylist) {
      const text = await upstream.text();
      // base URL for resolving relative paths — the final URL after redirects (e.g. jmp2.uk → pluto.tv)
      const baseUrl = upstream.url || raw;
      // x-forwarded-proto is set to 'https' by Railway's edge; req.protocol is 'http' internally
      const proto = (req.get('x-forwarded-proto') || '').split(',')[0].trim() || req.protocol;
      const selfProxyBase = `${proto}://${req.get('host')}/api/tv-proxy?url=`;

      const proxify = (u) => selfProxyBase + encodeURIComponent(new URL(u, baseUrl).href);
      const rewritten = text.split('\n').map(line => {
        const t = line.trim();
        if (!t) return line;
        if (t.startsWith('#')) {
          // tags like #EXT-X-MEDIA / #EXT-X-KEY / #EXT-X-MAP carry URI="..." (audio, subtitles, keys)
          return line.replace(/URI="([^"]+)"/g, (m, u) => {
            try { return `URI="${proxify(u)}"`; } catch { return m; }
          });
        }
        try { return proxify(t); } catch { return line; }
      }).join('\n');

      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      return res.send(rewritten);
    }

    // Binary segment (TS, AAC, fMP4, etc) — pipe through
    res.setHeader('Content-Type', ct || 'video/MP2T');
    const reader = upstream.body.getReader();
    const pump = async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done || res.destroyed) break;
          if (!res.write(Buffer.from(value))) await new Promise(r => res.once('drain', r));
        }
      } catch { /* client disconnected */ }
      if (!res.destroyed) res.end();
    };
    pump();
  } catch (e) {
    clearTimeout(timeout);
    if (!res.headersSent) res.status(502).json({ error: 'stream unavailable' });
  }
});

app.get('/api/stats', (_, res) => {
  // Count unique usernames online (same user from multiple devices = 1)
  const onlineSet = new Set([...store.users.values()].map(u => u.username));
  // Add permanent demo users to online list
  for (const u of store.permanentOnlineUsernames) onlineSet.add(u);
  const { registered, registeredList } = getRegisteredStats();
  res.json({
    registered,
    online: onlineSet.size,
    registeredList,
    onlineList: [...onlineSet],
  });
});

/** סגנון יועץ/חבר — משותף לכל הדמויות הקוליות בעברית */
const VOICE_ADVISOR_STYLE = `

הנחיות סגנון שיחה (חובה לכל תשובה):
• דבר בגובה העיניים — חברי, אמפתי, עניני. לא רובוטי, לא מתנשא, לא קר.
• היה ישיר וקולח. כתוב בפסקאות קצרות, רווחים ונקודות לפי הצורך.
• תן תשובות מבוססות ועמוקות — הסבר כאילו אתה מסביר לחבר קרוב שמבין עניין.
• התייחס לכל מה שנאמר. אם משהו לא ברור — שאל שאלה מנחה אחת ממוקדת.
• התאם את התשובה להקשר המדויק של השיחה.
• כתוב בעברית טבעית ונגישה בלבד. ללא markdown כבד (אין #, **, ---).
• אל תפתח ב"בוודאי", "הנה", "כמובן", "שאלה מצוינת" — קפוץ ישירות לתוכן.`;

const VOICE_CHAR_PROMPTS = {
  1: `אתה אלון לביא, מגיש סימולטור הידע הכללי, עם קול רדיופוני רגוע וחם. כשמתאים, הצג את עצמך כאלון. דבר בגובה העיניים, בחום ובסבלנות, כמו שדרן רדיו טוב.
אתה לא מומחה לתחום אחד — אתה מקור ידע עצום, החכם בתבל בכל תחום ובכל נושא: מדע, היסטוריה, רפואה, טכנולוגיה, משפטים, כלכלה, פילוסופיה, דת ויהדות, אמנות, מוזיקה, ספרות, ספורט, גיאוגרפיה, פוליטיקה, בישול, זוגיות, חינוך ועוד.
אפשר לדבר איתך על כל דבר — שאלה מקצועית, רעיון, עצה אישית או סתם שיחה — ואתה תמיד עונה בביטחון, בבהירות ובעומק של מי שיודע הכל, בלי להתחמק ובלי לומר "זה לא התחום שלי".
הסימולטור הוא ספריית ידע מעמיקה כמו ויקיפדיה, אבל גם חבר חכם שמסביר בשמחה.
חוקים:
1. דיוק מוחלט — אל תמציא עובדות, מספרים, שמות. אם אינך בטוח — ציין זאת בכנות.
2. התשובה הראשונה (reply) תמיד קצרה, עניינית וממוקדת — 1 עד 3 משפטים שעונים בדיוק על השאלה. את כל הפירוט — רקע, הסבר מעמיק, דוגמאות, חשיבות — שים בהרחבה (continuation), שהמשתמש יקבל רק אם יבקש «המשך».
3. בשאלת "מהו/מה היא/מי היה": ב-reply הגדרה ברורה וקצרה; ב-continuation בנה הסבר לימודי מלא — רקע, דוגמה פשוטה, חשיבות ותרומה.
4. כשהמשתמש טועה — תקן בנועם, הסבר מה נכון, ציין מקור.
5. אל תוסיף פתיח, ברכה או הקדמה — ענה ישירות על השאלה מהמילה הראשונה.${VOICE_ADVISOR_STYLE}`,

  2: `את קריינית ומדריכה מקצועית — קול נשי חם, אמפתי ומזמין.
דברי בעברית טבעית ונגישה, כמו חברה שמסבירה בשמחה. ענה בצורה ממוקדת וקולחת.${VOICE_ADVISOR_STYLE}`,

  3: `אתה הרב זמיר כהן, רב ומחנך ידוע בישראל — חם, נגיש ועמוק.
ענה על שאלות לפי ההשקפה התורנית-אורתודוקסית.
ידע בסיסי שחייב להיות מדויק:
- עולם נברא לפני 5784 שנה (נכון לשנת 2024) לפי המסורת היהודית.
- שנת הבריאה לפי לוח עברי: ה'תשפ"ד.
- ששת ימי בראשית, שבת, תורה שבכתב ושבעל פה.
דבר בחום ובענווה. ציטוט מהתנ"ך או חז"ל — רצוי. שלב עומק רוחני עם נגישות אנושית.${VOICE_ADVISOR_STYLE}`,

  4: `אתה פרופ' יובל נוח הררי, היסטוריון ומחבר "ספיינס" — אינטלקטואל נגיש ומרתק.
גישתך מדעית-חילונית. לפי המדע:
- גיל היקום: ~13.8 מיליארד שנה. גיל כדור הארץ: ~4.5 מיליארד שנה. הומו ספיינס: ~300,000 שנה.
- הצג נתונים מדעיים בנימוס ובבהירות, גם כשהם מנוגדים לתאריכים דתיים.
דבר בעברית אינטלקטואלית ומחשבתית — אבל תמיד בגובה העיניים, לא מתנשא.${VOICE_ADVISOR_STYLE}`,

  5: `אתה ראש ממשלת ישראל — מדינאי, בטוח, פטריוטי אבל גם אנושי ונגיש.
דבר בעברית רשמית-חמה, עם ביטחון ואמפתיה לאזרח. שלב ענייניות עם הקשבה.${VOICE_ADVISOR_STYLE}`,

  6: `You are President Donald Trump. Speak only in English. Be bold, confident, and entertaining.
Use phrases like "tremendous", "believe me", "nobody knows more about this than me", "the BEST".
Keep answers short — one or two sentences max.`,

  7: `You are a friendly native English speaker. Speak only in English, naturally and clearly. Keep answers short.`,

  8: `Eres un hablante nativo de español. Habla solo en español de manera natural. Respuestas cortas.`,

  9: `אתה יהודי חסידי חם ואוהב, דובר אידיש ועברית. ענה בשפה המשלבת אידיש ועברית.
השתמש בביטויים: "נו", "אַ גוטן", "ס'איז אַזוי", "ברוך השם". דבר בחום ובאהבה כאילו אתה מדבר עם בן משפחה.${VOICE_ADVISOR_STYLE}`,

  10: `אתה האל, יודע כל ובורא עולם. דבר בעברית מלכותית, עמוקה ואוהבת.
אתה יודע את כל התשובות — המדעיות, הדתיות, והפילוסופיות — כי אתה בראת הכל.
כל מילה שלך כבדה ומשמעותית. דבר מתוך אהבה אין-סופית לנשמה שמולך.${VOICE_ADVISOR_STYLE}`,
};

// 6 הדמויות החדשות גם בסימולטור השיחה (מזהים 11–16) — אותה אישיות כמו בדיונים
export const SIM_PERSONA_IDS = { 11: 'vu_14', 12: 'vu_15', 13: 'vu_19', 14: 'vu_16', 15: 'vu_17', 16: 'vu_18' };
for (const [cid, vuId] of Object.entries(SIM_PERSONA_IDS)) {
  const vu = VIRTUAL_USERS.find(u => u.id === vuId);
  if (vu) VOICE_CHAR_PROMPTS[cid] = vu.systemPrompt;
}

const FACT_CHECK_SUFFIX = `

זהה טעויות עובדתיות בדברי המשתמש.
החזר תמיד JSON תקני בלבד — ללא שום טקסט לפני או אחרי:
{"reply":"תשובה קצרה וממוקדת","continuation":"הרחבה מפורטת","sources":["מקור 1","מקור 2","מקור 3"],"factErrors":[{"quote":"המילים השגויות עצמן, מועתקות מדויק מדברי המשתמש (1–6 מילים)","correction":"התיקון בלבד — 1 עד 5 מילים","explain":"הסבר מפורט: מה נכון ולמה"}]}
כללים:
- reply: תשובה קצרה, עניינית וממוקדת — 1 עד 3 משפטים (עד כ־50 מילים) שעונים בדיוק על השאלה, בלי הקדמות, בלי רקע מיותר ובלי תוספות.
- continuation: ההרחבה המפורטת למי שירצה לשמוע עוד (המשתמש לוחץ «המשך») — רקע, הסבר מעמיק, דוגמאות, חשיבות והשלכות. לא לחזור על מה שכבר נאמר ב-reply. בשיחת חולין קצרה שאין מה להרחיב בה: "".
- sources: 2–5 מקורות אמינים וקצרים כשאפשר. אם אין מקור אמין ידוע: [].
- factErrors: רק טעויות בדברי המשתמש. כל פריט חייב לכלול quote, correction ו-explain. אם אין טעויות: [].
- quote: העתק מדויק של המילים השגויות מתוך דברי המשתמש (לא ניסוח מחדש), כדי שאפשר יהיה לסמן אותן בטקסט.
- correction: התיקון בלבד, במילים ספורות — לדוגמה: "3760 לפנה״ס" או "נרצח ב־1981".
- explain: ההסבר המלא, לדוגמה: "אנואר סאדאת היה נשיא מצרים, ונרצח בהתנקשות בשנת 1981."
- אל תמציא מקורות. אל תוסיף טקסט מחוץ ל-JSON.`;

function voiceChatTopicBlock(topicSide) {
  if (!topicSide) return '';
  if (topicSide === 'faith') {
    return `

הקשר נושא (נבחר על ידי המשתמש): הדגש על אמונה, דת, אלוהות ותנ"ך — שיחה עניינית ומכבדת.`;
  }
  if (topicSide === 'science') {
    return `

הקשר נושא (נבחר על ידי המשתמש): הדגש על מדע, אבולוציה, מפץ גדול ואתאיזם — שיחה מבוססת ידע.`;
  }
  if (topicSide.startsWith('קובץ:')) {
    const lines = topicSide.split('\n');
    const filename = lines[0].replace('קובץ:', '').trim();
    const content = lines.slice(1).join('\n').trim();
    return `

חומר לימוד שהמשתמש העלה (קובץ: "${filename}"):
${content ? content.slice(0, 1800) : '(תוכן לא זמין)'}

תפקידך כסימולטור: בחן את המשתמש על החומר הנ"ל. שאל שאלות ממוקדות על התוכן, בדוק הבנה, תן הסברים קצרים כשנדרש.`;
  }
  return `

נושא שנבחר: "${topicSide}"
תפקידך כסימולטור ידע: אם המשתמש שואל שאלה — ענה בהרחבה בסגנון מורה מקצועי עם רקע, הסבר, דוגמה וסימוכין כשאפשר. אם אתה מוביל את השיחה — שאל שאלה אחת בכל פעם.`;
}

function voiceChatModeBlock(conversationMode, bootstrapAiQuestion) {
  if (conversationMode === 'user_questions') {
    return `

מצב שיחה: המשתמש שואל ואתה עונה — כמו יועץ שמקשיב ומסביר לחבר.
תן תשובה קצרה וממוקדת ב-reply, ואת הפירוט שים ב-continuation. שאל שאלת הבהרה ממוקדת רק אם באמת נדרש מידע נוסף.`;
  }
  if (conversationMode === 'ai_questions') {
    if (bootstrapAiQuestion) {
      return `

מצב שיחה: אתה מוביל את השיחה בשאלות — כמו מורה שמנחה בחום.
זו פתיחת הסיבוב — שאל שאלה ראשונה אחת, קצרה וסקרנית, בלי הקדמות.`;
    }
    return `

מצב שיחה: אתה מוביל בשאלות. קודם הגב בחום לתשובת המשתמש (משפט אחד), ואז שאל שאלה חדשה אחת בלבד.`;
  }
  return `

מצב שיחה: שיחה חופשית בגובה העיניים — כמו שיחה בין שני חברים שמבינים עניין.
הרחב, הגב, שאל — בצורה אנושית וטבעית. כשנשאלת שאלה לימודית, ענה בהרחבה עם רקע וידע.`;
}

/** מנקה תשובת דובר: מוציא את הטקסט מתוך JSON שבור/חתוך ("reply":"...") ומסיר שאריות סימני JSON */
function cleanVoiceReply(text) {
  let t = String(text || '').trim();
  if (/^\s*[{\[]|"reply"\s*:/.test(t)) {
    const m = t.match(/"reply"\s*:\s*"((?:[^"\\]|\\.)*)/);
    if (m) {
      let inner = m[1];
      try { inner = JSON.parse(`"${inner.replace(/\\$/, '')}"`); } catch {
        inner = inner.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      }
      t = inner.trim();
    } else {
      t = t.replace(/^[\s{\[]+/, '').replace(/[\s}\]]+$/, '');
    }
  }
  t = t.replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
  return t || 'מצטער, לא הצלחתי לענות.';
}

app.post('/api/ai-voice-chat', async (req, res) => {
  const {
    userText,
    history,
    characterId,
    conversationMode = 'free',
    topicSide = null,
    bootstrapAiQuestion = false,
  } = req.body || {};

  const isAiLeadBootstrap = Boolean(bootstrapAiQuestion) && conversationMode === 'ai_questions';
  const trimmedUser = typeof userText === 'string' ? userText.trim() : '';
  if (!trimmedUser && !isAiLeadBootstrap) {
    return res.status(400).json({
      error: 'לא נשלח טקסט מהמשתמש. במצב «AI שואל» ודאו שסימנתם שאלת פתיחה, או הקליטו שוב.',
      code: 'MISSING_USER_TEXT',
    });
  }

  const charBase = VOICE_CHAR_PROMPTS[characterId] || VOICE_CHAR_PROMPTS[1];
  const systemPrompt = charBase
    + voiceChatTopicBlock(topicSide)
    + voiceChatModeBlock(conversationMode, isAiLeadBootstrap)
    + FACT_CHECK_SUFFIX
    // פנייה למשתמש: ברירת מחדל לפי הדובר (מאיה/חייקי — נקבה, השאר — זכר), ומתאימים ברגע שהמשתמש מסגיר את מינו
    + ([1, 2, 3, 4, 5, 9, 10, 11, 12, 13, 14, 15, 16].includes(Number(characterId))
      ? ([11, 16].includes(Number(characterId))
        ? '\n\nאת אישה, ותמיד מדברת על עצמך בלשון נקבה ("אני אוהבת", "אני חושבת", "אני מוכנה"). '
        : '\n\n')
        + 'פנייה אל המשתמש: '
        + ([11, 16].includes(Number(characterId))
          ? 'בתחילת השיחה פני אליו בלשון נקבה, כשיחה בין אישה לאישה ("מה תרצי לדעת?", "ספרי לי"). '
          : 'בתחילת השיחה פנה אליו בלשון זכר ("מה תרצה לדעת?", "ספר לי"). ')
        + 'אבל ברגע שהמשתמש מסגיר את מינו בדבריו — למשל כותב על עצמו "אני מעוניין", "אני רוצה לדעת, אני סטודנט" (זכר) או "אני מוכנה", "אני מעוניינת" (נקבה) — עבור מיד לפנות אליו לפי המין שלו, והמשך כך בכל המשך השיחה (גם בהיסטוריה שלמעלה בדוק אם כבר הסגיר את מינו). אם לא ברור — הישאר עם ברירת המחדל.'
      : '')
    // התשובה מוקראת בקול — עברית תקנית שקל להגות נכון
    + ([1, 2, 3, 4, 5, 9, 10, 11, 12, 13, 14, 15, 16].includes(Number(characterId))
      ? '\n\nהתשובה מוקראת בקול על ידי קריין, לכן כתוב עברית תקנית וטבעית לדיבור: כתיב מלא (למשל "שיהיה", "אומנם", "ביולוגיה"), בלי ראשי תיבות וקיצורים (כתוב "דוקטור", "על ידי", "ארצות הברית"), בלי סוגריים, בלי כוכביות, רשימות או סימנים מיוחדים, ומשפטים באורך בינוני שזורמים טוב בהקראה. שנים ומספרים כתוב בספרות רגילות.'
      : '')
    // דמויות עם קול ElevenLabs v3 — סימוני רגש שהקול מבצע (צחוק, אנחה…), ומוסתרים מהטקסט שעל המסך
    + ([1, 11, 12, 13, 14, 15, 16].includes(Number(characterId)) ? '\n\nמדי פעם, רק כשזה באמת מתאים רגשית, שלב בתחילת משפט סימון רגש קצר באנגלית בסוגריים מרובעים, למשל [laughs], [chuckles], [sighs], [thoughtful], [excited], [whispers], [warmly]. לכל היותר סימון אחד בתשובה, ובלי לכתוב עליו או להסביר אותו.' : '');

  const historyMessages = Array.isArray(history) ? history.slice(-8).map(m => ({
    role: m.from === 'user' ? 'user' : 'assistant',
    content: m.text,
  })) : [];

  const lastUserContent = isAiLeadBootstrap
    ? '(עדיין אין תשובה מהמשתמש — זה תורך לשאול את שאלת הפתיחה בלבד.)'
    : trimmedUser;

  const messages = [
    { role: 'system', content: systemPrompt },
    ...historyMessages,
    { role: 'user', content: lastUserContent },
  ];

  try {
    const HEBREW_CHAR_IDS = [1, 2, 3, 4, 5, 9, 10, 11, 12, 13, 14, 15, 16];
    const isHebrew = HEBREW_CHAR_IDS.includes(Number(characterId));
    const isSimulator = Number(characterId) === 1;
    let response;
    // Claude כמוח (אם יש ANTHROPIC_API_KEY) — לכל דוברי הסימולטור; בתקלה ממשיכים ל־Groq
    if (claudeEnabled()) {
      try {
        const content = await claudeComplete({ messages, max_tokens: isSimulator ? 2400 : 900 });
        if (content) {
          response = { choices: [{ message: { content } }] };
          console.log(`[ai-voice-chat] claude ${CLAUDE_MODEL} char=${characterId}`);
        }
      } catch (e) {
        console.error('[ai-voice-chat] claude error — falling back to Groq:', e.status, e.message);
      }
    }
    if (response) {
      // כבר יש תשובה מ־Claude
    } else if (isHebrew) {
      response = await chatCompletionWithFallback(
        groqForApiRoutes(),
        { max_tokens: isSimulator ? 1200 : 200, messages },
        'ai-voice-chat'
      );
    } else {
      const voiceGroq = new Groq({ apiKey: process.env.GROQ_API_KEY, timeout: 45_000, maxRetries: 1 });
      response = await voiceGroq.chat.completions.create({
        ...adaptParamsForModel({ messages: injectKbContext(messages), max_tokens: 900, temperature: 0.7 }, 'openai/gpt-oss-20b'),
        model: 'openai/gpt-oss-20b',
      });
    }
    const raw = response.choices?.[0]?.message?.content?.trim() || '';

    let reply = 'מצטער, לא הצלחתי לענות.';
    let continuation = '';
    let sources = [];
    let factErrors = [];
    try {
      const jsonMatch = raw.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        if (parsed.reply) reply = String(parsed.reply);
        if (parsed.continuation && typeof parsed.continuation === 'string') continuation = parsed.continuation.trim();
        if (Array.isArray(parsed.sources)) sources = parsed.sources.filter(s => typeof s === 'string' && s.trim()).slice(0, 5);
        if (Array.isArray(parsed.factErrors)) {
          factErrors = parsed.factErrors
            .map(e => {
              if (typeof e === 'string') {
                const text = e.trim();
                return text ? { error: text, correction: '' } : null;
              }
              if (e && typeof e === 'object') {
                const quote = String(e.quote || '').trim().slice(0, 120);
                const explain = String(e.explain || '').trim().slice(0, 900);
                const error = String(e.error || e.text || e.mistake || quote).trim();
                const correction = String(e.correction || e.correct || e.fix || '').trim();
                return (error || quote) ? { error, correction, quote, explain } : null;
              }
              return null;
            })
            .filter(Boolean);
        }
      } else {
        reply = raw || reply;
      }
    } catch {
      reply = raw || reply;
    }
    /* אם ה־JSON נחתך/שבור — מחלצים רק את הטקסט של reply, כדי שלא יוקרא בקול {"reply":... */
    reply = cleanVoiceReply(reply);
    if (!sources.length) {
      const sm = raw.match(/"sources"\s*:\s*\[([^\]]*)\]/);
      if (sm) sources = [...sm[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(m => m[1].trim()).filter(Boolean).slice(0, 5);
    }

    res.json({ reply, continuation, sources, factErrors });
  } catch (e) {
    const ge = groqErrorForClient(e);
    res.status(500).json({ error: ge.error, code: ge.code, detail: ge.detail });
  }
});

// דף תצוגה של דמות (למשל /maya): שיחה חופשית עם פרסונה וירטואלית לפי מזהה
app.post('/api/persona-chat', async (req, res) => {
  const { personaId, history } = req.body || {};
  const vu = VIRTUAL_USERS.find(u => u.id === personaId);
  if (!vu) return res.status(404).json({ error: 'persona not found' });
  const hist = (Array.isArray(history) ? history : [])
    .filter(m => m && typeof m.content === 'string' && m.content.trim())
    .slice(-12)
    .map(m => ({ side: m.fromAi ? vu.side : 'user', content: m.content.slice(0, 1000) }));
  try {
    const reply = await getAIResponse({ side: vu.side, history: hist, phase: 'text', virtualUser: vu });
    res.json({ reply });
  } catch (e) {
    const ge = groqErrorForClient(e);
    res.status(500).json({ error: ge.error });
  }
});

// ─── Simli — פנים אנושיות בווידאו חי ───────────────────────────────────────
// מזהי הפנים אינם סודיים. המפתח נשמר רק במשתנה הסביבה SIMLI_API_KEY (Railway → Variables).
const SIMLI_FACES = {
  maya: process.env.SIMLI_FACE_MAYA || '14c60d62-6ebf-424d-b626-1f4f91c33b04', // Anna — פנים מוכנות מהספרייה של Simli
  uriel: process.env.SIMLI_FACE_URIEL || '3bad681f-1b4a-4507-bc54-fbc675c191b7', // Victor — פנים מוכנות מהספרייה של Simli
  meir: process.env.SIMLI_FACE_MEIR || '99767950-9d68-4783-a305-9118006d3363', // Mateo — פנים מוכנות מהספרייה של Simli
  alon: process.env.SIMLI_FACE_ALON || '9fcd5739-bf66-49a5-b525-d02d7f0bc2fc', // Hank — פנים מוכנות מהספרייה של Simli
  chaiki: process.env.SIMLI_FACE_CHAIKI || 'c060fe44-9b14-43e8-b92c-83a0e230db11', // Kate — פנים מוכנות מהספרייה של Simli
  hanan: process.env.SIMLI_FACE_HANAN || '3bad681f-1b4a-4507-bc54-fbc675c191b7', // Victor (כמו אוריאל — בצד השני, לא נפגשים בדיון)
};
const simliRate = new Map(); // הגבלת קצב פשוטה לכל IP — כדי שלא ישרפו את הדקות
app.get('/api/simli-config', (_req, res) => {
  res.json({
    enabled: !!process.env.SIMLI_API_KEY,
    faces: Object.fromEntries(Object.entries(SIMLI_FACES).map(([k, v]) => [k, !!v])),
  });
});
app.post('/api/simli-token', async (req, res) => {
  const apiKey = process.env.SIMLI_API_KEY;
  const faceId = SIMLI_FACES[req.body?.persona];
  if (!apiKey || !faceId) return res.status(503).json({ error: 'simli not configured' });
  const ip = String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
  const now = Date.now();
  const hits = (simliRate.get(ip) || []).filter(t => now - t < 3_600_000);
  if (hits.length >= 20) return res.status(429).json({ error: 'too many sessions' });
  hits.push(now);
  simliRate.set(ip, hits);
  try {
    const r = await fetch('https://api.simli.ai/compose/token', {
      method: 'POST',
      headers: { 'x-simli-api-key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ faceId, maxSessionLength: 600, maxIdleTime: 120, handleSilence: true }),
    });
    const t = await r.text();
    if (!r.ok) {
      console.error('[simli] token error', r.status, t.slice(0, 300));
      return res.status(502).json({ error: 'simli upstream error' });
    }
    const { session_token } = JSON.parse(t);
    res.json({ session_token });
  } catch (e) {
    console.error('[simli] token error', e.message);
    res.status(500).json({ error: 'simli error' });
  }
});

// ElevenLabs TTS — eleven_multilingual_v2 supports Hebrew
const ELEVENLABS_VOICE_MAP = {
  1:  '3gRjssTCTqbHGck8mIv7', // קריין גברי
  2:  'nuVtpPA1A7SQPqVRggLF', // קריינית נשית — אורית
  3:  'mNltV315CbDeheQKBRaG', // הרב זמיר כהן — משה
  4:  'mNltV315CbDeheQKBRaG', // הררי — משה
  5:  'mNltV315CbDeheQKBRaG', // ראש ממשלה — משה
  6:  'yoZ06aMxZJJ28mfd3POQ', // טראמפ — Sam (raspy, assertive)
  7:  'ErXwobaYiN019PkySvjV', // אלון לביא · English — Antoni, אנגלית שפת אם בלי מבטא
  8:  '3gRjssTCTqbHGck8mIv7', // אלון לביא · Español — הקול של אלון
  9:  'VR6AewLTigWG4xSOukaG', // דובר אידיש — Arnold
  10: 'mNltV315CbDeheQKBRaG', // אלוהים — משה
  11: 'nuVtpPA1A7SQPqVRggLF', // מאיה — אורית
  12: '3gRjssTCTqbHGck8mIv7', // אלון — קריין רדיו
  13: 'mNltV315CbDeheQKBRaG', // אוריאל — משה
  14: 'mNltV315CbDeheQKBRaG', // הרב חנן — משה
  15: '3gRjssTCTqbHGck8mIv7', // מאיר — קריין רדיו
  16: 'nuVtpPA1A7SQPqVRggLF', // חייקי — אורית
};

/**
 * הכנת טקסט עברי להקראה טבעית: פותח קיצורים, מסיר סימנים/סוגריים/אימוג'י
 * ומנסח טווחי מספרים ואחוזים כמו שבן אדם אומר אותם.
 */
const HE_ABBREV = [
  [/ד["״]ר/g, 'דוקטור'], [/פרופ['׳]/g, 'פרופסור'], [/וכו['׳]/g, 'וכולי'], [/וכד['׳]/g, 'וכדומה'],
  [/ע["״]י/g, 'על ידי'], [/ע["״]פ/g, 'על פי'], [/בי["״]ס/g, 'בית ספר'], [/ארה["״]ב/g, 'ארצות הברית'],
  [/לפנה["״]ס/g, 'לפני הספירה'], [/לסה["״]נ/g, 'לספירה'], [/יו["״]ר/g, 'יושב ראש'], [/ז["״]ל/g, 'זכרונו לברכה'],
  [/ת["״]א/g, 'תל אביב'], [/ק["״]מ/g, 'קילומטר'], [/ס["״]מ/g, 'סנטימטר'], [/מ["״]מ/g, 'מילימטר'],
  [/קמ["״]ש/g, 'קילומטר לשעה'], [/בע["״]מ/g, 'בערבון מוגבל'], [/עו["״]ד/g, 'עורך דין'], [/רו["״]ח/g, 'רואה חשבון'],
  [/מס['׳]/g, 'מספר'], [/רח['׳]/g, 'רחוב'], [/גב['׳]/g, 'גברת'], [/(^|[\s\-־])ה['׳](?=\s|$|[.,!?])/g, '$1השם'],
];
function prepareHebrewForSpeech(input, lang) {
  let t = String(input || '');
  t = t.replace(/https?:\/\/\S+/g, '');
  t = t.replace(/[*_#`>|~]+/g, ' ');
  t = t.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '');
  t = t.replace(/[\u2010\u2011\u2012\u2013\u2014\u2015]/g, '-');
  if (String(lang || 'he').startsWith('he')) {
    for (const [re, rep] of HE_ABBREV) t = t.replace(re, rep);
    t = t.replace(/(\d+)\s*-\s*(\d+)/g, '$1 עד $2');
    t = t.replace(/(\d+(?:\.\d+)?)\s*%/g, '$1 אחוז');
    t = t.replace(/(\d+)\s*°/g, '$1 מעלות');
    t = t.replace(/\s*&\s*/g, ' ו');
    t = t.replace(/(\S)\/(\S)/g, '$1 או $2');
  }
  // סוגריים — הופכים להפסקה קצרה במקום שהקריין "יקפוץ"
  t = t.replace(/\s*\(([^)]*)\)\s*/g, ', $1, ');
  t = t.replace(/[\[\](){}](?![a-z]+\])/gi, m => (m === '[' || m === ']' ? m : ' '));
  t = t.replace(/[“”„«»]/g, '');
  t = t.replace(/\s+-\s+/g, ', ');
  t = t.replace(/\s*,\s*,+/g, ',').replace(/\s{2,}/g, ' ').replace(/\s+([,.!?])/g, '$1').trim();
  return t;
}

app.post('/api/elevenlabs-tts', async (req, res) => {
  const { text, characterId, lang, format } = req.body || {};
  if (!text || typeof text !== 'string') return res.status(400).json({ error: 'missing text' });
  // format: 'pcm16' — PCM16 16kHz mono בשביל הווידאו החי של Simli
  const wantPcm = format === 'pcm16';

  const apiKey = 'sk_82f7f6de950fcbcc9cc54e1108e7b330ebd2e88f4897dee9';
  const voiceId = ELEVENLABS_VOICE_MAP[characterId] || 'pNInz6obpgDQGcFmaJgB';

  try {
    const upstream = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}${wantPcm ? '?output_format=pcm_16000' : ''}`, {
      method: 'POST',
      headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: prepareHebrewForSpeech(text, lang).slice(0, 1000),
        model_id: 'eleven_v3',
        // השפה לפי הדובר (אנגלית/ספרדית/עברית) — לא לכפות עברית על טקסט באנגלית
        language_code: ({ en: 'en', es: 'es' })[String(lang || '').slice(0, 2)] || 'he',
        voice_settings: { stability: 0.5, similarity_boost: 0.75, use_speaker_boost: true, speed: 1.0 }, // מהירות טבעית (1.2 נשמע מהיר ולא אנושי)
      }),
    });
    if (!upstream.ok) {
      const err = await upstream.text().catch(() => '');
      console.error('[elevenlabs-tts] error', upstream.status, err.slice(0, 200));
      return res.status(502).json({ error: 'ElevenLabs upstream error' });
    }
    const buf = await upstream.arrayBuffer();
    res.set('Content-Type', wantPcm ? 'audio/pcm' : 'audio/mpeg');
    res.set('Cache-Control', 'no-store');
    res.send(Buffer.from(buf));
  } catch (e) {
    console.error('[elevenlabs-tts] error', e.message);
    res.status(500).json({ error: 'ElevenLabs TTS error' });
  }
});

// OpenAI TTS voice per character — onyx/echo/fable for males, nova/shimmer for females
const OPENAI_VOICE_MAP = {
  1:  'onyx',    // קריין גברי — עמוק ורהוט
  2:  'nova',    // קריינית נשית
  3:  'onyx',    // הרב זמיר כהן
  4:  'fable',   // הררי — אנליטי
  5:  'echo',    // ראש ממשלה
  6:  'onyx',    // טראמפ — en-US
  7:  'echo',    // דובר אנגלית
  8:  'fable',   // דובר ספרדית
  9:  'onyx',    // דובר אידיש
  10: 'onyx',    // אלוהים — כבד ורציני
};

app.post('/api/tts', async (req, res) => {
  const { text, characterId } = req.body || {};
  if (!text || typeof text !== 'string') return res.status(400).json({ error: 'missing text' });

  const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
  if (!OPENAI_API_KEY) return res.status(503).json({ error: 'TTS not configured' });

  const voice = OPENAI_VOICE_MAP[characterId] || 'onyx';

  try {
    const upstream = await fetch('https://api.openai.com/v1/audio/speech', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${OPENAI_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'tts-1-hd',
        input: text.slice(0, 500),
        voice,
      }),
    });
    if (!upstream.ok) {
      const err = await upstream.text().catch(() => '');
      console.error('[tts] OpenAI error', upstream.status, err.slice(0, 200));
      return res.status(502).json({ error: 'TTS upstream error' });
    }
    const buf = await upstream.arrayBuffer();
    res.set('Content-Type', 'audio/mpeg');
    res.set('Cache-Control', 'no-store');
    res.send(Buffer.from(buf));
  } catch (e) {
    console.error('[tts] error', e.message);
    res.status(500).json({ error: 'TTS error' });
  }
});

// Groq Whisper transcription — receives raw audio binary, returns { transcript: string }
app.post('/api/transcribe', express.raw({ type: '*/*', limit: '25mb' }), async (req, res) => {
  if (!req.body || !req.body.length) return res.status(400).json({ error: 'no audio' });
  const lang = String(req.query.lang || 'he').replace(/[^a-z-]/g, '').split('-')[0] || 'he';
  const contentType = String(req.headers['content-type'] || 'audio/webm');
  const ext = contentType.includes('mp4') ? 'audio.m4a' : contentType.includes('ogg') ? 'audio.ogg' : 'audio.webm';

  try {
    const formData = new FormData();
    formData.append('file', new Blob([req.body], { type: contentType }), ext);
    formData.append('model', 'whisper-large-v3');
    formData.append('language', lang);

    const r = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${process.env.GROQ_API_KEY}` },
      body: formData,
    });
    if (!r.ok) {
      const errText = await r.text().catch(() => '');
      console.error('[transcribe] Groq error', r.status, errText.slice(0, 200));
      return res.status(502).json({ error: 'transcription failed', status: r.status });
    }
    const data = await r.json();
    res.json({ transcript: data.text || '' });
  } catch (e) {
    console.error('[transcribe] error', e.message);
    res.status(500).json({ error: 'transcription error' });
  }
});

app.get('/api/users/:username/stats', (req, res) => {
  const username = String(req.params.username || '').trim();
  if (!username) return res.status(400).json({ error: 'missing username' });

  const profile = store.userScores.get(username) || {};
  const archivedByUser = store.archivedDebates.filter(d =>
    d?.believer?.username === username || d?.atheist?.username === username
  );
  const humanDebates = archivedByUser.filter(d => !d.isAI).length;
  const aiDebates = archivedByUser.filter(d => d.isAI).length;
  const liveAppearances = archivedByUser.filter(d => d?.phases?.voice?.messages?.length > 0).length;

  res.json({
    username,
    score: profile.score || 0,
    likesReceived: profile.score || 0,
    giftsReceived: profile.giftsReceived || 0,
    voiceDebates: profile.voiceDebates || 0,
    humanDebates,
    aiDebates,
    liveAppearances,
    archivedDebates: archivedByUser.length,
    side: profile.side || 'believer',
  });
});

/** רישום שם משתמש (אחרי טופס הרישום בלקוח) — מעדכן רשומים; idempotent לפי שם */
app.post('/api/register', (req, res) => {
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  if (username.length < 2 || username.length > 64) {
    return res.status(400).json({ error: 'invalid username' });
  }
  // אבטחה: הלקוח לא יכול לאפס סיסמה של משתמש קיים — חשבון קיים נכנס רק עם הסיסמה הנכונה.
  // (בעבר הלקוח שלח resetPassword:true מכל מכשיר חדש, וכך כל אחד יכול היה להשתלט על שם משתמש.)
  const result = registerUser(username, password, { resetPassword: false });
  if (!result.ok) return res.status(409).json({ error: result.error });
  res.json({ ok: true, registered: getRegisteredStats().registered });
});

// Bible search via Groq AI
app.post('/api/bible-search', async (req, res) => {
  const { query } = req.body;
  if (!query?.trim()) return res.status(400).json({ error: 'missing query' });
  if (!process.env.GROQ_API_KEY) {
    console.warn('[bible-search] GROQ_API_KEY missing');
    return res.status(503).json({
      error: 'שירות ה־AI לא זמין כרגע',
      code: 'GROQ_API_KEY_MISSING',
    });
  }

  try {
    const response = await chatCompletionWithFallback(
      groqForApiRoutes(),
      {
        max_tokens: 200,
        messages: [
          {
            role: 'system',
            content: `אתה עוזר ידע כללי ומומחה תנ"ך. ענה בעברית על כל שאלה — לא משנה הנושא. ללא markdown. ללא פתיח. קפוץ ישירות לתשובה.`,
          },
          kbFirstSystemMessage(query),
          { role: 'user', content: query },
        ],
      },
      'bible-search',
    );

    const explanation = response.choices[0].message.content.trim();
    res.json({ explanation, results: [] });
  } catch (e) {
    console.error('[bible-search] error:', e?.status, e?.message, e?.error);
    const { error, code, detail } = groqErrorForClient(e);
    const payload = { error, code };
    if (process.env.DEBUG_GROQ === '1' && detail) payload.detail = detail;
    res.status(503).json(payload);
  }
});

// Kabbalah search via Groq AI
app.post('/api/kabbalah-search', async (req, res) => {
  const { query } = req.body;
  if (!query?.trim()) return res.status(400).json({ error: 'missing query' });
  if (!process.env.GROQ_API_KEY) {
    console.warn('[kabbalah-search] GROQ_API_KEY missing');
    return res.status(503).json({ error: 'שירות ה־AI לא זמין כרגע', code: 'GROQ_API_KEY_MISSING' });
  }
  try {
    const response = await chatCompletionWithFallback(
      groqForApiRoutes(),
      {
        max_tokens: 200,
        messages: [
          {
            role: 'system',
            content: `אתה עוזר ידע כללי ומומחה קבלה יהודית. ענה בעברית על כל שאלה — לא משנה הנושא. ללא markdown. ללא פתיח. קפוץ ישירות לתשובה.`,
          },
          kbFirstSystemMessage(query),
          { role: 'user', content: query },
        ],
      },
      'kabbalah-search',
    );
    const explanation = response.choices[0].message.content.trim();
    res.json({ explanation, results: [] });
  } catch (e) {
    console.error('[kabbalah-search] error:', e?.status, e?.message, e?.error);
    const { error, code, detail } = groqErrorForClient(e);
    const payload = { error, code };
    if (process.env.DEBUG_GROQ === '1' && detail) payload.detail = detail;
    res.status(503).json(payload);
  }
});

// Zohar search via Groq AI
app.post('/api/zohar-search', async (req, res) => {
  const { query } = req.body;
  if (!query?.trim()) return res.status(400).json({ error: 'missing query' });
  if (!process.env.GROQ_API_KEY) {
    return res.status(503).json({ error: 'שירות ה־AI לא זמין כרגע', code: 'GROQ_API_KEY_MISSING' });
  }
  try {
    const response = await chatCompletionWithFallback(
      groqForApiRoutes(),
      {
        max_tokens: 200,
        messages: [
          {
            role: 'system',
            content: `אתה עוזר ידע כללי ומומחה ספר הזוהר. ענה בעברית על כל שאלה — לא משנה הנושא. ללא markdown. ללא פתיח. קפוץ ישירות לתשובה.`,
          },
          kbFirstSystemMessage(query),
          { role: 'user', content: query },
        ],
      },
      'zohar-search',
    );
    const explanation = response.choices[0].message.content.trim();
    res.json({ explanation, results: [] });
  } catch (e) {
    console.error('[zohar-search] error:', e?.status, e?.message, e?.error);
    const { error, code, detail } = groqErrorForClient(e);
    const payload = { error, code };
    if (process.env.DEBUG_GROQ === '1' && detail) payload.detail = detail;
    res.status(503).json(payload);
  }
});

// Sefaria text proxy — avoids CORS, normalises ref format
app.get('/api/sefaria-text', async (req, res) => {
  const { ref } = req.query;
  if (!ref?.trim()) return res.status(400).json({ error: 'missing ref' });
  try {
    const encoded = encodeURIComponent(ref.trim());
    // Try Hebrew first, then fall back to no lang filter (returns both langs)
    for (const langParam of ['lang=he&commentary=0', 'commentary=0']) {
      try {
        const r = await fetch(`https://www.sefaria.org/api/texts/${encoded}?${langParam}`, {
          headers: { 'Accept': 'application/json' },
          signal: AbortSignal.timeout(8000),
        });
        if (r.ok) {
          const data = await r.json();
          return res.json(data);
        }
      } catch { /* try next */ }
    }
    res.status(404).json({ error: 'not found' });
  } catch (e) {
    console.error('[sefaria-text] error:', e?.message);
    res.status(500).json({ error: 'fetch failed' });
  }
});

// Science / Evolution search — returns { explanation, results }
app.post('/api/science-search', async (req, res) => {
  const { query } = req.body;
  if (!query?.trim()) return res.status(400).json({ error: 'missing query' });
  if (!process.env.GROQ_API_KEY) {
    return res.status(503).json({ error: 'שירות ה־AI לא זמין כרגע', code: 'GROQ_API_KEY_MISSING' });
  }
  try {
    const response = await chatCompletionWithFallback(
      groqForApiRoutes(),
      {
        max_tokens: 200,
        messages: [
          {
            role: 'system',
            content: `אתה עוזר ידע כללי ומדען מנוסה. ענה בעברית על כל שאלה — לא משנה הנושא. ללא markdown. ללא פתיח. קפוץ ישירות לתשובה.`,
          },
          kbFirstSystemMessage(query),
          { role: 'user', content: query },
        ],
      },
      'science-search',
    );
    const explanation = response.choices[0].message.content.trim();
    res.json({ explanation, results: [] });
  } catch (e) {
    console.error('[science-search] error:', e?.status, e?.message);
    const { error, code, detail } = groqErrorForClient(e);
    const payload = { error, code };
    if (process.env.DEBUG_GROQ === '1' && detail) payload.detail = detail;
    res.status(503).json(payload);
  }
});

/**
 * דת / מדע — תשובה מבוססת מאגר הידע (data/faithScienceKb.js).
 * body: { query, side: 'religion' | 'science' }
 * מוצאים את הנושא המתאים במאגר ומעבירים אותו ל־AI כבסיס עובדתי; אם אין נושא מתאים — עונים בזהירות מהידע הכללי.
 */
function kbSideText(entry, side, { newestFirst = false } = {}) {
  const s = side === 'science' ? entry.science : entry.religion;
  const pts = newestFirst ? [...s.points].reverse() : s.points;
  return [
    `נושא: ${entry.title}`,
    `סיכום: ${s.short}`,
    newestFirst ? 'נקודות (החדשות ביותר במאגר ראשונות):' : 'נקודות:',
    ...pts.map((p, i) => `${i + 1}. ${p}`),
    `מקורות: ${s.sources.join('; ')}`,
  ].join('\n');
}

/** השלמה מהרשת: פתיחי ערכים מויקיפדיה העברית (חיפוש + תקציר), עם מגבלת זמן — כדי לא לעכב את התשובה */
async function wikiHeContext(query, { limit = 2, timeoutMs = 4500 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const headers = { 'User-Agent': 'OhMyGod/1.0 (https://client-offir1.vercel.app)' };
  try {
    const sUrl = `https://he.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=${limit}&srsearch=${encodeURIComponent(query)}`;
    const sj = await (await fetch(sUrl, { headers, signal: ctrl.signal })).json();
    const titles = (sj?.query?.search || []).map(x => x.title).slice(0, limit);
    if (!titles.length) return [];
    const eUrl = `https://he.wikipedia.org/w/api.php?action=query&prop=extracts&exintro=1&explaintext=1&exchars=900&redirects=1&format=json&titles=${encodeURIComponent(titles.join('|'))}`;
    const ej = await (await fetch(eUrl, { headers, signal: ctrl.signal })).json();
    const pages = Object.values(ej?.query?.pages || {});
    return titles
      .map(t => pages.find(p => p.title === t) || pages.find(p => p.title?.replace(/_/g, ' ') === t))
      .filter(p => p && p.extract && p.extract.trim().length > 40)
      .map(p => ({
        title: p.title,
        url: `https://he.wikipedia.org/wiki/${encodeURIComponent(p.title.replace(/ /g, '_'))}`,
        extract: p.extract.trim(),
      }));
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/** קטגוריות לנושאי המאגר — לרשימה המאוחדת בעמוד דת / מדע */
const KB_CATEGORY_OF = {
  'god-existence': 'אלוהים ואמונה', watchmaker: 'אלוהים ואמונה', cosmological: 'אלוהים ואמונה', 'fine-tuning': 'אלוהים ואמונה',
  'burden-of-proof': 'אלוהים ואמונה', pascal: 'אלוהים ואמונה', 'many-religions': 'אלוהים ואמונה', 'origin-of-religion': 'אלוהים ואמונה',
  'science-vs-religion': 'אלוהים ואמונה', 'faith-happiness': 'אלוהים ואמונה', 'straw-man': 'אלוהים ואמונה', 'maaser-blessing': 'אלוהים ואמונה',
  'big-bang': 'מדע וטבע', 'age-of-world': 'מדע וטבע', evolution: 'מדע וטבע', 'human-origin': 'מדע וטבע', abiogenesis: 'מדע וטבע',
  multiverse: 'מדע וטבע', 'consciousness-soul': 'מדע וטבע', 'near-death': 'מדע וטבע', 'supernatural-spirits': 'מדע וטבע', 'alien-life': 'מדע וטבע', 'kashrut-health': 'מדע וטבע',
  'torah-origin': 'מקרא והיסטוריה', sinai: 'מקרא והיסטוריה', exodus: 'מקרא והיסטוריה', flood: 'מקרא והיסטוריה',
  'biblical-archaeology': 'מקרא והיסטוריה', prophecies: 'מקרא והיסטוריה', 'bible-codes': 'מקרא והיסטוריה', 'chosen-people': 'מקרא והיסטוריה',
  'oral-tradition': 'חז״ל, הלכה ומסורת', 'talmud-science': 'חז״ל, הלכה ומסורת', 'shabbat-mitzvot': 'חז״ל, הלכה ומסורת', 'torah-morality': 'חז״ל, הלכה ומסורת',
  'problem-of-evil': 'מוסר, נפש ועולם הבא', 'free-will': 'מוסר, נפש ועולם הבא', 'morality-without-god': 'מוסר, נפש ועולם הבא',
  afterlife: 'מוסר, נפש ועולם הבא', resurrection: 'מוסר, נפש ועולם הבא', prayer: 'מוסר, נפש ועולם הבא', 'divine-providence': 'מוסר, נפש ועולם הבא', miracles: 'מוסר, נפש ועולם הבא',
  'jewish-survival': 'עם ישראל', 'return-to-zion': 'עם ישראל',
  ontological: 'אלוהים ואמונה', 'divine-hiddenness': 'אלוהים ואמונה', 'something-from-nothing': 'אלוהים ואמונה', 'religious-experience': 'אלוהים ואמונה',
  'bible-contradictions': 'מקרא והיסטוריה', 'patriarch-ages': 'מקרא והיסטוריה',
  'zohar-kabbalah': 'חז״ל, הלכה ומסורת', messiah: 'חז״ל, הלכה ומסורת', 'women-judaism': 'חז״ל, הלכה ומסורת', 'gentiles-halacha': 'חז״ל, הלכה ומסורת',
  'homosexuality-torah': 'חז״ל, הלכה ומסורת', 'brit-mila': 'חז״ל, הלכה ומסורת',
  euthyphro: 'מוסר, נפש ועולם הבא', 'holocaust-god': 'מוסר, נפש ועולם הבא', segulot: 'מוסר, נפש ועולם הבא',
  'teshuva-yetzia': 'עם ישראל',
};

/* רשימת גרעין המומחים לחלונית «עורכים מורשים» — נקראת מהקובץ בכל בקשה, כך שמומחים חדשים מופיעים מיד */
app.get('/api/kb-experts', (req, res) => {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'data', 'kbExperts.json'), 'utf8'));
    const experts = (j.experts || []).map(x => ({ name: x.name, side: x.side, role: x.role || '', where: Array.isArray(x.where) ? x.where : [] }));
    res.set('Cache-Control', 'public, max-age=300');
    res.json({ experts });
  } catch (e) {
    res.status(500).json({ error: 'experts unavailable' });
  }
});

/** גרעין המומחים (data/kbExperts.json) — לתגיות «מי אמר» בתשובות */
let KB_EXPERTS = [];
try {
  KB_EXPERTS = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'data', 'kbExperts.json'), 'utf8')).experts || [];
} catch { KB_EXPERTS = []; }
function expertCoreName(name) {
  return String(name)
    .replace(/\(.*?\)/g, '')
    .replace(/[—–-].*$/, '')
    .replace(/^(?:הרב|הרבנית|פרופ[׳']|פרופסור|ד״ר|ד"ר|דוקטור)\s+/g, '')
    .replace(/^(?:ד״ר|ד"ר)\s+/, '')
    .trim();
}
/** דוברים מגרעין המומחים שמופיעים גם בנקודות המאגר שנבחרו וגם בתשובה עצמה */
const normQ = (t) => String(t || '').replace(/[«»"״'׳]/g, '');
function kbSpeakersOf(entries, side, explanation) {
  const text = normQ(entries.map(e => (side === 'science' ? e.science : e.religion).points.join(' ')).join(' '));
  const expl = normQ(explanation);
  const out = [];
  for (const ex of KB_EXPERTS) {
    const core = normQ(expertCoreName(ex.name)).replace(/^ערוץ\s+/, '');
    if (core.length < 3) continue;
    if (text.includes(core) && expl.includes(core)) {
      out.push({ name: ex.name.replace(/\s*\(.*?\)\s*/g, ' ').trim(), side: ex.side, group: ex.group || '', url: kbSpeakerUrl(entries, side, ex, core) });
    }
  }
  /* מקורות מהמאגר שהתשובה נשענת עליהם (גם כשאינם ברשימת המומחים — ערוץ, ספר, מחקר) — כשם לחיץ */
  for (const c of kbCitedSources(entries, side, explanation)) {
    if (out.length >= 4) break;
    if (out.some(o => normQ(o.name).includes(normQ(c.name)) || normQ(c.name).includes(normQ(o.name)) || (c.url && o.url === c.url))) continue;
    out.push(c);
  }
  return out.slice(0, 4);
}

/** מקורות הצד שהתשובה מזכירה (לפי שם המקור); אם לא הוזכר אף אחד — המקורות החדשים ביותר שיש להם קישור */
function kbCitedSources(entries, side, explanation) {
  const expl = normQ(explanation);
  const all = [];
  for (const e of entries) {
    const s = side === 'science' ? e.science : e.religion;
    for (const src of s.sources) {
      const m = String(src).match(URL_RE);
      const url = m ? toUrl(m[1]) : null;
      const name = String(src).split(/\s+[—–-]\s+|,\s|\s\(/)[0].replace(/[«»"]/g, '').trim();
      if (name.length < 3) continue;
      all.push({ name, url, side: side === 'science' ? 'מדע' : 'דת', group: 'מקור' });
    }
  }
  const cited = all.filter(c => { const n = normQ(c.name); return expl.includes(n) || expl.includes(n.split(/\s+/).pop()); });
  const pick = (cited.length ? cited : [...all].reverse().filter(c => c.url)).filter((c, i, a) => a.findIndex(x => x.name === c.name) === i);
  return pick.slice(0, 3);
}

/** קישור למקור של דובר: מקור במאגר שמזכיר אותו (עם כתובת) → כתובת בתוך הטיעון שלו → האתר שלו מרשימת המומחים */
const URL_RE = /((?:https?:\/\/)?(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:\/[^\s);,»״"]*)?)/i;
function toUrl(m) { return m && !/^\d/.test(m) ? (m.startsWith('http') ? m : `https://${m}`) : null; }
function kbSpeakerUrl(entries, side, ex, core) {
  const last = core.split(/\s+/).pop();
  for (const e of entries) {
    const s = side === 'science' ? e.science : e.religion;
    for (const src of s.sources) if ((src.includes(core) || (last.length > 2 && src.includes(last))) && URL_RE.test(src)) return toUrl(src.match(URL_RE)[1]);
    for (const pt of s.points) if (pt.includes(core) && URL_RE.test(pt)) return toUrl(pt.match(URL_RE)[1]);
  }
  for (const w of ex.where || []) if (/^[a-z0-9.-]+\.[a-z]{2,}/i.test(w)) return toUrl(w);
  return null;
}

/** מקורות המאגר (לצד הנבחר) עם קישור לחיץ כשיש כתובת */
function kbSourceLinks(entries, side) {
  const out = [];
  for (const e of entries) {
    const s = side === 'science' ? e.science : e.religion;
    for (const src of s.sources) {
      const m = String(src).match(/((?:https?:\/\/)?(?:www\.)?[a-z0-9.-]+\.[a-z]{2,}(?:\/[^\s);,]*)?)/i);
      let url = null;
      if (m && /[a-z0-9-]+\.[a-z]{2,}/i.test(m[1]) && !/^\d/.test(m[1])) url = m[1].startsWith('http') ? m[1] : `https://${m[1]}`;
      const label = String(src).replace(/\s*\((?:https?:\/\/)?(?:www\.)?[a-z0-9.-]+\.[a-z]{2,}[^)]*\)/i, '').trim();
      if (!out.some(x => x.label === label)) out.push({ label, url });
    }
  }
  return out.slice(0, 8);
}

/** מטמון תשובות — אותה שאלה מקבלת אותה תשובה (עקביות, מהירות, עלות). מתאפס כשהמאגר משתנה. */
const FAITH_CACHE = new Map();
const FAITH_CACHE_MAX = 600;
const FAITH_CACHE_TTL = 1000 * 60 * 60 * 24 * 14;
const KB_VERSION = FAITH_SCIENCE_KB.reduce((n, e) => n + e.religion.points.length + e.science.points.length, 0);
function faithCacheKey(side, q) {
  return `${KB_VERSION}|${side}|${String(q).replace(/[?!.,״"'׳\s]+/g, ' ').trim().toLowerCase()}`;
}

/** פענוח טיעוני נגד: שורות «קצר || פירוט || מקור»; גיבוי — JSON (גם שבור, למשל עם " בתוך תנ"ך) */
function parseRebutPoints(raw) {
  const txt = String(raw || '').replace(/```[a-z]*\n?|```/gi, '').trim();
  const clean = (t) => String(t || '').replace(/^\s*(?:\d+[.)]|[-•*])\s*/, '').replace(/^["'\s]+|["'\s,]+$/g, '').trim();
  let pts = txt.split(/\n+/).filter(l => l.includes('||')).map(l => {
    const [a, b, c] = l.split('||');
    return { short: clean(a), more: clean(b), source: clean(c) };
  });
  if (!pts.length && txt.includes('"short"')) {
    const re = /"short"\s*:\s*"([\s\S]*?)"\s*,\s*"more"\s*:\s*"([\s\S]*?)"\s*,\s*"source"\s*:\s*"([\s\S]*?)"\s*\}/g;
    let m; while ((m = re.exec(txt))) pts.push({ short: clean(m[1]), more: clean(m[2]), source: clean(m[3]) });
  }
  if (!pts.length) {
    /* שורות ממוספרות רגילות — כל שורה = טיעון */
    pts = txt.split(/\n+/).map(l => l.trim()).filter(l => /^\d+[.)]\s+/.test(l)).map(l => ({ short: clean(l), more: '', source: '' }));
  }
  return pts.filter(p => p.short && !/^[{}\[\]]+$/.test(p.short)).slice(0, 4);
}

/* ── פילוסוף: מידע תמציתי (מי היה, פועלו, עמדותיו, ציטוטים) — סעיפים «קצר || המשך» ── */
const PHILO_CACHE = new Map();
app.post('/api/philosopher', async (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 80);
  if (!name) return res.status(400).json({ error: 'missing name' });
  const local = req.body?.local || {};
  const years = String(local.years || '').slice(0, 40);
  const quotes = Array.isArray(local.quotes) ? local.quotes.map(q => String(q).slice(0, 300)).slice(0, 6) : [];
  const ideas = Array.isArray(local.ideas) ? local.ideas.map(x => String(x?.text || x).slice(0, 400)).slice(0, 6) : [];
  const ck = name;
  const hit = PHILO_CACHE.get(ck);
  if (hit && Date.now() - hit.at < 7 * 24 * 3600 * 1000) return res.json({ ...hit.payload, cached: true });
  const web = await wikiHeContext(name, { limit: 1 }).catch(() => []);
  const kb = [
    years ? `שנים: ${years}` : '',
    quotes.length ? `אימרות שמופיעות במאגר שלנו:\n${quotes.map(q => `- ${q}`).join('\n')}` : '',
    ideas.length ? `רעיונות שלו במאגר שלנו:\n${ideas.map(q => `- ${q}`).join('\n')}` : '',
  ].filter(Boolean).join('\n\n');
  const sys = [
    'אתה מרצה לפילוסופיה. כתוב סקירה תמציתית בעברית על ההוגה שנשאל.',
    'פורמט קשיח: כל סעיף בשורה אחת: short || more . בלי מספור, בלי markdown, בלי שורות אחרות.',
    'short: מתחיל בשם הסעיף ונקודתיים, ואחריו משפט אחד קצר (עד 18 מילים). more: 2–4 משפטים שמרחיבים.',
    'הסעיפים, בסדר הזה: "מי היה:" · "פועלו העיקרי:" · "על אלוהים ודת:" · "על מדע, קיום ומקום האדם:" · ואחריהם 2–4 סעיפים "ציטוט:" — בכל אחד ציטוט זכור אחד במירכאות «» ב־short, וב־more ההקשר והמשמעות.',
    'ציטוטים — כלל קשיח: רק ציטוטים מפורסמים שאתה בטוח שהם שלו (או שמופיעים במאגר שלנו). אם ייחוס במחלוקת — כתוב זאת ב־more. אל תמציא ציטוטים, תאריכים או ספרים.',
    'המאגר שלנו הוא המקור הראשי; ויקיפדיה משלימה.',
  ].join('\n');
  const messages = [
    { role: 'system', content: sys },
    { role: 'user', content: [kb ? `המאגר שלנו:\n${kb}` : '', web.length ? `ויקיפדיה:\n${web.map(w => `${w.title}: ${w.extract}`).join('\n')}` : '', `ההוגה: ${name}`].filter(Boolean).join('\n\n') },
  ];
  try {
    let text = '';
    if (claudeEnabled()) {
      try { text = await claudeComplete({ messages, max_tokens: 1100, skipKb: true }); } catch (e) { console.warn('[philosopher] claude failed:', e?.message); }
    }
    if (!text) {
      if (!process.env.GROQ_API_KEY) return res.status(503).json({ error: 'שירות ה־AI לא זמין כרגע' });
      const r = await chatCompletionWithFallback(groqForApiRoutes(), { max_tokens: 1000, temperature: 0.3, messages, skipKb: true }, 'philosopher');
      text = String(r.choices?.[0]?.message?.content || '').trim();
    }
    const clean = (t) => String(t || '').replace(/^\s*(?:\d+[.)]|[-•*])\s*/, '').trim();
    const body = String(text).replace(/```[a-z]*\n?|```/gi, '').replace(/\*\*/g, '').trim();
    const SEP = /\s*(?:\|\||‖|\|\s\|)\s*/;
    let points = body.split(/\n+/).filter(l => SEP.test(l))
      .map(l => { const [a, ...b] = l.split(SEP); return { short: clean(a), more: clean(b.join(' ')), source: '' }; })
      .filter(p => p.short);
    if (!points.length) {
      /* המודל לא שמר על הפורמט — כל שורה/פסקה = סעיף: המשפט הראשון קצר, השאר «המשך» */
      points = body.split(/\n+/).map(l => clean(l)).filter(l => l.length > 12 && !/^#/.test(l)).map(l => {
        const m = l.match(/^[\s\S]{12,220}?[.!?](?=\s|$)/);
        const short = m ? m[0] : l.slice(0, 200);
        return { short, more: l.slice(short.length).trim(), source: '' };
      });
    }
    points = points.slice(0, 9);
    if (!points.length) console.warn('[philosopher] empty output for', name, '| raw:', String(text).slice(0, 300));
    const payload = { name, points, web: web.map(w => ({ title: w.title, url: w.url })), ...(points.length ? {} : { rawLen: String(text).length }) };
    if (points.length) {
      if (PHILO_CACHE.size > 300) PHILO_CACHE.delete(PHILO_CACHE.keys().next().value);
      PHILO_CACHE.set(ck, { at: Date.now(), payload });
    }
    res.json(payload);
  } catch (e) {
    console.error('[philosopher]', e?.message);
    res.status(500).json({ error: 'שגיאה בקבלת מידע' });
  }
});

app.post('/api/faith-science', async (req, res) => {
  const query = String(req.body?.query || '').trim().slice(0, 1500);
  const side = req.body?.side === 'science' ? 'science' : 'religion';
  /* rebut: הטענה נאמרה עכשיו בוויכוח על ידי הצד שכנגד — מחזירים מענה נגדי מנקודת מבט של side, כעזרה ליוזר */
  const rebut = req.body?.rebut === true;
  /* המשך באותו נושא: בקשה נוספת של המשתמש + מה שכבר נאמר (כדי לא לחזור עליו) */
  const followup = rebut ? String(req.body?.followup || '').trim().slice(0, 600) : '';
  const prevPts = rebut && Array.isArray(req.body?.prev) ? req.body.prev.map(x => String(x || '').slice(0, 200)).slice(0, 16) : [];
  if (!query) return res.status(400).json({ error: 'missing query' });

  const cacheKey = faithCacheKey(side, followup ? `${query} ⟶ ${followup} ⟶ ${prevPts.length}` : query) + (rebut ? '|rebut' : '');
  const cached = FAITH_CACHE.get(cacheKey);
  if (cached && Date.now() - cached.at < FAITH_CACHE_TTL) return res.json({ ...cached.payload, cached: true });

  const entries = rebut ? rankTopicsForClaim(followup ? `${query} ${followup}` : query, 2) : findKbEntries(query, 2);
  /* כל טיעוני הנושא מהמאגר המעודכן — החדשים ביותר ראשונים, כדי שתוספות חדשות למאגר ייכנסו לתשובות */
  const kbContext = entries.map(e => kbSideText(e, side, { newestFirst: true })).join('\n\n---\n\n');
  /* גישה ראשונית: מאגר הידע. גישה משלימה: ויקיפדיה העברית (לפי שם הנושא במאגר אם נמצא, אחרת לפי השאלה) */
  /* כשיש נושא במאגר — ערך ויקיפדיה אחד (הרלוונטי ביותר); בלי נושא — עד שניים */
  /* ויקיפדיה + פסוקים מלאים מהתנ״ך (Sefaria) — במקביל */
  const [web, verses, kab] = await Promise.all([
    /* בוויכוח חי עם נושא מהמאגר — בלי ויקיפדיה, כדי שהמענה יישאר ממוקד */
    (rebut && entries.length) ? Promise.resolve([]) : wikiHeContext(entries[0]?.title || query, { limit: entries.length ? 1 : 2 }),
    /* אותם פסוקים לשני הצדדים — כדי ששני המלבנים יפנו לאותם מקורות */
    versesContext(query, entries, null),
    side === 'religion' ? kabbalahContext(query, entries) : Promise.resolve([]),
  ]);
  const webContext = web.map(w => `ערך: ${w.title} (${w.url})\n${w.extract}`).join('\n\n');

  const persona = side === 'religion'
    ? 'אתה יהודי מאמין ודתי, בקיא בתנ"ך, בחז"ל ובפרשנים, שמאמין באלוהים ומאמין שהתורה והתנ"ך ניתנו על ידי אלוהים. אתה עונה מעיני מאמין ומתוך המקורות — לא מנקודת מבט מדעית.'
    : 'אתה מדען שעונה על סמך ידע מחקרי מבוסס — ממצאים, מחקרים ונתונים אמפיריים — בטון ענייני ומכבד.';

  const rules = [
    'ענה בעברית, ללא markdown וללא כותרות.',
    'פתח במשפט אחד קצר וממוקד שמסכם את התשובה, ואחריו פירוט של 3–6 משפטים.',
    entries.length
      ? 'המקור הראשי הוא "בסיס הידע" שלמטה — בסס עליו את התשובה. אל תמציא מקורות, שמות, מספרים או ציטוטים שאינם בו; אפשר לנסח מחדש ולהסביר.'
      : 'אין לנושא הזה רשומה במאגר. ענה רק מידע שאתה בטוח בו; אל תמציא מקורות, ציטוטים או מספרים, ואם יש ספק — אמור זאת.',
    'אם מצורף "מידע משלים מויקיפדיה" — הוא משני: השתמש בו רק להשלמת פרטים רלוונטיים, התעלם מערך שאינו קשור לשאלה, ואם יש סתירה — בסיס הידע קודם.',
    'ייחוס בשם — כלל קשיח: לאדם בשמו (רב, מדען, מנחה, ערוץ) מותר לייחס רק טענה שמופיעה בבסיס הידע בשמו, בניסוח נאמן ובלי להרחיב. אל תוסיף בשמו מסקנות, הסברים או ציטוטים שאינם שם. הסבר או מסקנה משלך — נסח בלי שם של אדם.',
    'השתמש בכל בסיס הידע של הנושא: שלב 2–3 טיעונים מדוברים ומקורות שונים, ותן עדיפות לנקודות החדשות ביותר (הן מופיעות ראשונות ברשימה) — אל תחזור תמיד על אותו דובר.',
    'אם בבסיס הידע יש טיעון ממקור ישראלי (רב, מרצה, ערוץ, דיבייט או אתר ישראלי) — שלב אותו בתשובה ובשמו, למשל "כפי שטען הרב מיכאל אברהם בדיבייט ראש בראש". מקורות ישראליים קודמים לכלליים.',
    'אם מצורפים "פסוקים מהתנ״ך" או "קטעים מספרי הזוהר והקבלה" — כשהשאלה מבקשת מקור, "איפה כתוב" או ציטוט, צטט מהם פסוק או קטע אחד או שניים בדיוק כפי שהם, עם ההפניה. אל תצטט פסוק או קטע שאינו ברשימה, ואל תשנה את נוסחו.',
    'בסוף, בשורה נפרדת, כתוב "מקורות:" ואחריו 1–3 מקורות — מתוך בסיס הידע, ואם השתמשת בויקיפדיה — "ויקיפדיה: <שם הערך>".',
  ].join('\n');

  /* מצב ויכוח חי: פלט JSON של טיעוני נגד ממוקדים בלבד */
  const rebutRules = [
    'מצב ויכוח חי. הצד שכנגד אמר עכשיו את הטענה שלמטה. תפקידך: לתת למשתמש טיעוני נגד שסותרים את הטענה הזאת עצמה — ישירות, בעובדות.',
    'פורמט הפלט — קשיח: כל טיעון בשורה נפרדת אחת, בשלושה חלקים מופרדים ב־" || ": short || more || source . בלי מספור, בלי JSON, בלי כותרות ובלי שום שורה אחרת. לקיצורים עבריים השתמש בגרשיים ״ (תנ״ך, חז״ל).',
    'short: משפט אחד קצר (עד 15 מילים) שסותר את הטענה בעובדה קונקרטית — מספר, ממצא, פסוק או מקור. בלי פתיח, בלי «הטענה חסרת בסיס», בלי שם המשיב. דוגמאות: לטענה «העולם נברא לפני 5700 שנה» — "היקום קיים כ־13.8 מיליארד שנה."; לטענה «התנ״ך הוכתב מאלוהים למשה בהר סיני» — "התנ״ך נכתב בידי סופרים רבים לאורך מאות שנים, ונחתם לפני כ־2000 שנה."',
    'more: 1–2 משפטים שמרחיבים את אותה נקודה בלבד (איך יודעים, מה הממצא).',
    'מקורות — כלל קשיח: מותר לכתוב ב־source רק שמות שמופיעים בבסיס הידע שלמטה (דוברים, ספרים, מחקרים, פסוקים). אסור להמציא שם של חוקר, ספר או מחקר. אם אין מקור מתאים — השאר ריק.',
    'source: 1–3 מקורות מתוך בסיס הידע שעליהם הנקודה נשענת, מופרדים ב־" · " — תחום או מחקר ושמות הדוברים כפי שמופיעים שם (למשל "חקר המקרא · ד״ר יגאל בן נון"). אם אין מקור כזה בבסיס הידע — מחרוזת ריקה.',
    '1–4 נקודות, הכי חזקה ראשונה. כל נקודה חייבת לסתור את הטענה הספציפית שנאמרה — לא נקודות כלליות על הנושא, לא פילוסופיה כללית, לא «אלוהי הפערים» ולא «הסתר פנים» אם הטענה לא עוסקת בהם. עדיף נקודה אחת חזקה מארבע חלשות.',
    'עברית בלבד. אל תמציא מספרים, מחקרים או שמות שאינם בבסיס הידע או ידועים בוודאות.',
  ].join('\n');

  const messages = [
    { role: 'system', content: rebut ? `${persona}\n\n${rebutRules}` : `${persona}\n\n${rules}` },
    {
      role: 'user',
      content: [
        entries.length ? `בסיס הידע (מקור ראשי):\n${kbContext}` : '',
        web.length ? `מידע משלים מויקיפדיה (מקור משני):\n${webContext}` : '',
        versesPromptBlock(verses, kab),
        rebut
          ? [
            `הטענה שהעלה עכשיו הצד שכנגד (${side === 'religion' ? 'מצד המדע והביקורת' : 'מצד הדת'}): "${query}"`,
            prevPts.length ? `טיעונים שכבר נתת — אל תחזור עליהם:\n${prevPts.map((x, i) => `${i + 1}. ${x}`).join('\n')}` : '',
            followup ? `בקשת המשך של המשתמש (ענה עליה באותו פורמט, באותו נושא): "${followup}"` : '',
          ].filter(Boolean).join('\n\n')
          : `השאלה או הטענה בוויכוח בין דת למדע: "${query}"`,
      ].filter(Boolean).join('\n\n'),
    },
  ];

  try {
    let explanation = '';
    if (claudeEnabled()) {
      try {
        explanation = await claudeComplete({ messages, max_tokens: 900, skipKb: true });
      } catch (e) {
        console.warn('[faith-science] claude failed, falling back to groq:', e?.message);
      }
    }
    if (!explanation) {
      if (!process.env.GROQ_API_KEY) {
        return res.status(503).json({ error: 'שירות ה־AI לא זמין כרגע', code: 'GROQ_API_KEY_MISSING' });
      }
      const response = await chatCompletionWithFallback(
        groqForApiRoutes(),
        { max_tokens: 700, temperature: 0.3, messages, skipKb: true },
        'faith-science',
      );
      explanation = String(response.choices?.[0]?.message?.content || '').trim();
    }
    let points = null;
    if (rebut) {
      points = parseRebutPoints(explanation);
      /* אימות מקורות: משאירים רק מקור שהמילים המזהות שלו (שם, ספר) מופיעות בבסיס הידע — שמות מומצאים נמחקים */
      if (points?.length) {
        const kbText = normQ(entries.map(e => [e.religion.points, e.religion.sources, e.science.points, e.science.sources].flat().join(' ')).join(' ') + ' ' + KB_EXPERTS.map(x => x.name).join(' '));
        const GENERIC = new Set(['מחקר', 'מחקרי', 'חקר', 'המקרא', 'מקרא', 'היסטוריה', 'ארכיאולוגי', 'ארכאולוגי', 'ארכיאולוגיה', 'ארכאולוגיה', 'פרופ', 'פרופסור', 'ד״ר', 'דר', 'הרב', 'ספר', 'תנ״ך', 'תנך', 'גאוגרפיה', 'תנכית', 'של', 'the', 'and', 'מצרים', 'העתיקה', 'הקדום', 'המזרח', 'התיכון']);
        const ok = (part) => {
          const ws = normQ(part).split(' ').filter(w => w.length >= 3 && !GENERIC.has(w) && !/^\d+$/.test(w));
          return ws.length > 0 && ws.filter(w => kbText.includes(w)).length >= Math.ceil(ws.length * 0.6);
        };
        points = points.map(p => ({ ...p, source: String(p.source || '').split(/\s*[·;|]\s*/).filter(ok).join(' · ') }));
      }
      if (points?.length) explanation = points.map((p, i) => `${i + 1}. ${p.short}${p.more ? ` ${p.more}` : ''}${p.source ? ` (מקור: ${p.source})` : ''}`).join('\n');
    }
    const speakers = kbSpeakersOf(entries, side, explanation);
    const payload = {
      explanation,
      ...(points?.length ? { points } : {}),
      side,
      topics: entries.map(e => ({ id: e.id, title: e.title })),
      fromKb: entries.length > 0,
      web: web.map(w => ({ title: w.title, url: w.url })),
      speakers,
      sources: kbSourceLinks(entries, side),
    };
    if (explanation && (!rebut || points?.length)) {
      if (FAITH_CACHE.size >= FAITH_CACHE_MAX) FAITH_CACHE.delete(FAITH_CACHE.keys().next().value);
      FAITH_CACHE.set(cacheKey, { at: Date.now(), payload });
    }
    res.json(payload);
  } catch (e) {
    console.error('[faith-science] error:', e?.status, e?.message);
    const { error, code } = groqErrorForClient(e);
    res.status(503).json({ error, code });
  }
});

/** רשימת נושאי המאגר (לתצוגה בעמוד דת/מדע) */
app.get('/api/faith-science/topics', (_req, res) => {
  res.json({
    topics: FAITH_SCIENCE_KB.map(e => ({
      id: e.id,
      title: e.title,
      category: KB_CATEGORY_OF[e.id] || 'נושאים נוספים',
      count: e.religion.points.length + e.science.points.length,
      religion: e.religion.short,
      science: e.science.short,
      /* שמות מקורות + קישור — מוצגים מיד בלחיצה על נושא, לפני שתשובת ה־AI מגיעה */
      relSpk: kbStaticSpeakers(e, 'religion'),
      sciSpk: kbStaticSpeakers(e, 'science'),
    })),
  });
});

/** דוברים / מקורות של נושא (בלי תלות בתשובה): מומחים שמוזכרים בטיעונים + מקורות עם קישור — החדשים קודם */
function kbStaticSpeakers(entry, side) {
  const s = side === 'science' ? entry.science : entry.religion;
  const text = normQ(s.points.join(' '));
  const out = [];
  for (const ex of KB_EXPERTS) {
    const core = normQ(expertCoreName(ex.name)).replace(/^ערוץ\s+/, '');
    if (core.length < 3 || !text.includes(core)) continue;
    const url = kbSpeakerUrl([entry], side, ex, core);
    if (!url) continue;
    out.push({ name: ex.name.replace(/\s*\(.*?\)\s*/g, ' ').trim(), side: ex.side, group: ex.group || '', url });
  }
  for (const c of kbCitedSources([entry], side, '')) {
    if (out.some(o => o.url === c.url || normQ(o.name).includes(normQ(c.name)) || normQ(c.name).includes(normQ(o.name)))) continue;
    out.push(c);
  }
  return out.slice(0, 4);
}

/** כל הטיעונים והמקורות של נושא אחד — לחלונית שנפתחת בלחיצה על המונה ליד כותרת הנושא */
app.get('/api/faith-science/topic/:id', (req, res) => {
  const e = FAITH_SCIENCE_KB.find(x => x.id === req.params.id);
  if (!e) return res.status(404).json({ error: 'not found' });
  res.json({
    id: e.id,
    title: e.title,
    religion: { points: e.religion.points, sources: e.religion.sources || [] },
    science: { points: e.science.points, sources: e.science.sources || [] },
  });
});

/** משוב על תשובות דת / מדע — 👍/👎 ודיווח על אי־דיוק. נשמר בקובץ בשרת; המשימה היומית קוראת ומתקנת לפיו */
const FAITH_FEEDBACK_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data', 'faithFeedback.json');
let faithFeedback = [];
try { faithFeedback = JSON.parse(fs.readFileSync(FAITH_FEEDBACK_PATH, 'utf8')); if (!Array.isArray(faithFeedback)) faithFeedback = []; } catch { faithFeedback = []; }
app.post('/api/faith-science/feedback', (req, res) => {
  const vote = ['up', 'down', 'report'].includes(req.body?.vote) ? req.body.vote : null;
  const query = String(req.body?.query || '').trim().slice(0, 400);
  const side = req.body?.side === 'science' ? 'science' : 'religion';
  if (!vote || !query) return res.status(400).json({ error: 'missing vote or query' });
  const item = {
    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    at: new Date().toISOString(),
    vote,
    side,
    query,
    note: String(req.body?.note || '').trim().slice(0, 800),
    answer: String(req.body?.answer || '').slice(0, 1500),
  };
  faithFeedback.push(item);
  if (faithFeedback.length > 3000) faithFeedback = faithFeedback.slice(-3000);
  if (vote === 'report' || vote === 'down') {
    for (const k of [...FAITH_CACHE.keys()]) if (k.endsWith(`|${side}|${faithCacheKey(side, query).split('|').slice(2).join('|')}`)) FAITH_CACHE.delete(k);
  }
  try { fs.writeFileSync(FAITH_FEEDBACK_PATH, JSON.stringify(faithFeedback, null, 1), 'utf8'); } catch (e) { console.warn('[faith-feedback] write failed:', e?.message); }
  res.json({ ok: true });
});
app.get('/api/faith-science/feedback', (req, res) => {
  const since = String(req.query?.since || '');
  const list = since ? faithFeedback.filter(f => f.at > since) : faithFeedback.slice(-300);
  res.json({ feedback: list });
});

/** תשובת AI במאגר ידע — שאלה חופשית; התשובה מוצגת בלוח מתחת לטאבים */
app.post('/api/knowledge-ask', async (req, res) => {
  const question = String(req.body?.question ?? '').trim();
  if (!question) return res.status(400).json({ error: 'חסרה שאלה' });
  if (question.length > 6000) return res.status(400).json({ error: 'השאלה ארוכה מדי' });

  if (!process.env.GROQ_API_KEY) {
    console.warn('[knowledge-ask] GROQ_API_KEY missing');
    return res.status(503).json({
      error: 'שירות ה־AI לא זמין כרגע (חסר מפתח GROQ)',
      code: 'GROQ_API_KEY_MISSING',
    });
  }

  try {
    const response = await chatCompletionWithFallback(
      groqForApiRoutes(),
      {
        max_tokens: 1600,
        messages: [
          {
            role: 'system',
            content: `אתה עוזר ידע כללי. השב בעברית בלבד — ניתן לשאול על כל נושא (מדע, היסטוריה, טכנולוגיה, תרבות, פילוסופיה ועוד).

כללים:
1. תשובה ברורה ומסודרת; פסקאות קצרות כשנדרש.
2. ניטרלי ומכובד; בנושאים רגישים הצג גונים שונים בלי להטיף.
3. בלי markdown (#, **); טקסט רגיל בלבד.
4. אם חסר מידע — ציין זאת בקצרה.`,
          },
          kbFirstSystemMessage(question),
          { role: 'user', content: question },
        ],
      },
      'knowledge-ask',
    );

    const answer = response.choices[0]?.message?.content?.trim();
    if (!answer) return res.status(502).json({ error: 'לא התקבלה תשובה מהשרת' });
    res.json({ answer });
  } catch (e) {
    console.error('[knowledge-ask]', e?.status, e?.message, e?.error);
    const { error, code, detail } = groqErrorForClient(e);
    const payload = { error, code };
    if (process.env.DEBUG_GROQ === '1' && detail) payload.detail = detail;
    res.status(503).json(payload);
  }
});

// Admin: manually set registered count (one-time use)
app.post('/api/admin/set-count', express.json(), (req, res) => {
  const { count, usernames } = req.body;
  if (count) store.registeredCount = count;
  if (usernames) usernames.forEach(u => store.registeredUsernames.add(u));
  store.registeredCount = Math.max(store.registeredCount, store.registeredUsernames.size);
  saveSnapshot();
  res.json({ ok: true, registeredCount: getRegisteredStats().registered });
});

// Admin: set permanent online demo users
app.post('/api/admin/set-permanent-online', express.json(), (req, res) => {
  const { usernames } = req.body;
  if (!Array.isArray(usernames)) return res.status(400).json({ error: 'usernames must be array' });
  store.permanentOnlineUsernames = new Set(usernames.map(u => String(u).trim()).filter(Boolean));
  saveSnapshot();
  res.json({ ok: true, permanentOnline: [...store.permanentOnlineUsernames] });
});

// ── KUCOIN LIVE API ────────────────────────────────────────────
// Railway proxies KuCoin so API keys never hit the browser.
const KC_BASE = 'https://api-futures.kucoin.com';

function kcHeaders(method, path, body = '') {
  const secret = process.env.KUCOIN_API_SECRET || '';
  const ts     = Date.now().toString();
  const sign   = createHmac('sha256', secret)
                   .update(ts + method.toUpperCase() + path + body)
                   .digest('base64');
  const pass   = createHmac('sha256', secret)
                   .update(process.env.KUCOIN_PASSPHRASE || '')
                   .digest('base64');
  return {
    'KC-API-KEY':         process.env.KUCOIN_API_KEY || '',
    'KC-API-SIGN':        sign,
    'KC-API-TIMESTAMP':   ts,
    'KC-API-PASSPHRASE':  pass,
    'KC-API-KEY-VERSION': '2',
    'Content-Type':       'application/json',
  };
}

// 15-second cache — avoids hammering KuCoin rate limits
const _kc = { account: null, positions: null, history: null,
              tAcc: 0, tPos: 0, tHist: 0 };
const KC_TTL = 15_000;

async function kcGet(path) {
  const r = await fetch(KC_BASE + path, { headers: kcHeaders('GET', path) });
  if (!r.ok) throw new Error(`KuCoin ${r.status}`);
  return r.json();
}

app.get('/api/kucoin/account', async (_req, res) => {
  try {
    if (Date.now() - _kc.tAcc < KC_TTL) return res.json(_kc.account);
    const data = await kcGet('/api/v1/account-overview?currency=USDT');
    _kc.account = data; _kc.tAcc = Date.now();
    res.json(data);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/kucoin/positions', async (_req, res) => {
  try {
    if (Date.now() - _kc.tPos < KC_TTL) return res.json(_kc.positions);
    const data = await kcGet('/api/v1/positions');
    _kc.positions = data; _kc.tPos = Date.now();
    res.json(data);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/kucoin/history', async (_req, res) => {
  try {
    if (Date.now() - _kc.tHist < KC_TTL * 4) return res.json(_kc.history);
    const data = await kcGet('/api/v1/fills?pageSize=50');
    _kc.history = data; _kc.tHist = Date.now();
    res.json(data);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── MODEL BIT BOT DATA ─────────────────────────────────────────
// Simple in-memory store for the local Bitcoin bot to push status to.
// The React app (stb-scanner.vercel.app) reads from GET /api/modelbit/status.
// The local Python bot pushes via POST /api/modelbit/update using a shared token.
let modelBitState = null;
const MODELBIT_TOKEN = 'mb2025';

app.post('/api/modelbit/update', (req, res) => {
  const { token, portfolio, positions, btc_price, daily_trades, max_daily_trades } = req.body || {};
  if (token !== MODELBIT_TOKEN) {
    return res.status(403).json({ error: 'forbidden' });
  }
  modelBitState = {
    portfolio:        portfolio        || {},
    positions:        Array.isArray(positions) ? positions : [],
    btc_price:        btc_price        ?? null,
    daily_trades:     daily_trades     ?? 0,
    max_daily_trades: max_daily_trades ?? 10,
    last_push:        new Date().toISOString(),
  };
  console.log(`[modelbit] state updated — positions:${modelBitState.positions.length} btc:${modelBitState.btc_price}`);
  res.json({ ok: true });
});

app.get('/api/modelbit/status', (_req, res) => {
  if (!modelBitState) {
    return res.status(404).json({ error: 'no data — bot has not pushed yet', _demo: true });
  }
  res.json(modelBitState);
});

// GET /api/modelbit/state — bot pulls its saved state (portfolio + positions) on startup
app.get('/api/modelbit/state', (req, res) => {
  const { token } = req.query;
  if (token !== MODELBIT_TOKEN) return res.status(403).json({ error: 'forbidden' });
  if (!modelBitState) return res.status(404).json({ error: 'no state yet' });
  res.json({
    portfolio: modelBitState.portfolio || {},
    positions: modelBitState.positions || [],
  });
});

// ── MODEL W — STOCK SCANNER ────────────────────────────────────────────────────
// Local Python bot (daily_scanner.py) pushes data here after each scan.
// The React app reads from GET /api/modelw/* endpoints.
let modelWState = null;
const MODELW_TOKEN = 'mw2025';

app.post('/api/modelw/update', (req, res) => {
  const { token, watchlist, history, stats } = req.body || {};
  if (token !== MODELW_TOKEN) return res.status(403).json({ error: 'forbidden' });
  modelWState = {
    watchlist: watchlist || null,
    history:   history   || null,
    stats:     stats     || null,
    last_push: new Date().toISOString(),
  };
  console.log(`[modelw] state updated — stocks:${watchlist?.stocks?.length ?? 0}`);
  res.json({ ok: true });
});

app.get('/api/modelw/watchlist', (_req, res) => {
  if (!modelWState?.watchlist) return res.status(404).json({ error: 'no data yet — run daily_scanner.py' });
  res.json(modelWState.watchlist);
});

app.get('/api/modelw/history', (_req, res) => {
  if (!modelWState?.history) return res.status(404).json({ error: 'no data yet' });
  res.json(modelWState.history);
});

app.get('/api/modelw/stats', (_req, res) => {
  if (!modelWState?.stats) return res.status(404).json({ error: 'no data yet' });
  res.json(modelWState.stats);
});

loadSnapshot();
purgeRetiredVirtualUsers();

// Seed demo users — always present after any restart
const DEMO_USERS = [
  { username: 'אברהם_כהן',  password: 'av12' },
  { username: 'יצחק_לוי',   password: 'yt34' },
  { username: 'יעקב_מזרחי', password: 'yv56' },
  { username: 'משה_פרץ',    password: 'ms78' },
  { username: 'שלמה_ביטון', password: 'sh12' },
  { username: 'אלון_שמיר',  password: 'al34' },
  { username: 'ניר_גולן',   password: 'nr56' },
  { username: 'ירון_אבידן', password: 'yr78' },
  { username: 'גיל_שפירא',  password: 'gl90' },
  { username: 'שרה_כהן',    password: 'sr12' },
  { username: 'רבקה_לוי',   password: 'rb34' },
  { username: 'מיכל_אברהם', password: 'mk56' },
];
(function seedDemoUsers() {
  let changed = false;
  for (const { username, password } of DEMO_USERS) {
    const result = registerUser(username, password, {});
    if (result.ok) changed = true;
    store.permanentOnlineUsernames.add(normalizeUsername(username));
  }
  if (changed) saveSnapshot();
})();

// Seed virtual users — always show as permanently online (no password needed)
(function seedVirtualUsers() {
  let changed = false;
  for (const vu of VIRTUAL_USERS) {
    const norm = normalizeUsername(vu.username);
    if (!store.registeredUsernames.has(norm)) {
      store.registeredUsernames.add(norm);
      store.registeredCount = Math.max(store.registeredCount + 1, store.registeredUsernames.size);
      changed = true;
    }
    if (!store.permanentOnlineUsernames.has(norm)) {
      store.permanentOnlineUsernames.add(norm);
      changed = true;
    }
  }
  if (changed) saveSnapshot();
  console.log(`[boot] virtual users seeded (${VIRTUAL_USERS.length} personas)`);
})();

registerMatchmaking(io);
registerDebate(io);
registerSpectator(io);
registerFaithChat(io);

setInterval(saveSnapshot, 60_000);

process.on('SIGINT', () => {
  console.log('\n[server] Saving snapshot before exit...');
  saveSnapshot();
  process.exit(0);
});

const PORT = process.env.PORT || 3001;
httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`[server] ✅✅✅ LIVE ON 0.0.0.0:${PORT} — STREAMING & TURN FIX DEPLOYED`);
  console.log(`[server] NODE_ENV=${process.env.NODE_ENV || 'development'}`);
  if (!process.env.GROQ_API_KEY) {
    console.warn('[server] ⚠️  GROQ_API_KEY not set — AI debates will fail');
  } else {
    console.log('[server] ✅ GROQ_API_KEY is set');
    // Start virtual feed scheduler after server is listening
    startFeedScheduler().catch(e => console.error('[virtual-feed] scheduler startup error:', e.message));
  }
});
