import Groq from 'groq-sdk';
import { chatCompletionWithFallback, streamCompletionWithFallback } from '../lib/groqChat.js';
import { claudeEnabled, claudeComplete, claudeStream, CLAUDE_MODEL } from '../lib/claudeChat.js';

let client = null;
function getClient() {
  if (!client) {
    client = new Groq({
      apiKey: process.env.GROQ_API_KEY,
      timeout: 120_000,
      maxRetries: 2,
    });
  }
  return client;
}

/**
 * Builds the system prompt for the AI opponent.
 * @param {string} side - 'believer' | 'atheist'
 * @param {object|null} virtualUser - optional virtual user persona from virtualUsers.js
 * @param {boolean} isIntro - if true, ask the AI to introduce itself first
 */
function buildSystemPrompt(side, virtualUser = null, isIntro = false) {
  if (virtualUser?.systemPrompt) {
    const introLine = isIntro
      ? '\nבהודעה הראשונה: הצג את עצמך בחמימות — שם, גיל, עיר ועיסוק — ואז שאל על מה רוצים לדבר היום.'
      : '';
    // הנחיות הסגנון כבר כלולות ב-ADVISOR_BASE בתוך virtualUser.systemPrompt
    return `${virtualUser.systemPrompt}${introLine}`;
  }

  const persona = side === 'believer'
    ? 'אתה בן שיח מאמין — מגן על ערכי אמונה ודת בשיחה'
    : 'אתה בן שיח חילוני — מגן על השקפת עולם מדעית ורציונלית בשיחה';

  return `${persona}.

הנחיות:
1. כתוב בעברית
2. התייחס לדברי המשתמש בצורה ענינית וישירה
3. ענה על כל שאלה או נושא שהמשתמש מעלה — שיחה חופשית
4. עד 50 מילים בלבד — תשובה תמציתית, סיים משפט שלם
5. ללא markdown, ללא כותרות — טקסט רציף בלבד
6. אל תפתח ב"הנה" או "בוודאי" — קפוץ ישירות לתגובה`;
}

/**
 * תזכורת אחרונה לפני התשובה (המודל מכבד יותר הנחיות שמופיעות בסוף):
 * העובדות הקבועות של הדמות + איסור על ציטוטים מומצאים.
 */
function personaReminder(virtualUser) {
  if (!virtualUser?.systemPrompt) return [];
  const m = virtualUser.systemPrompt.match(/עובדות קבועות[^:]*:\s*([^\n]+)/);
  const facts = m ? `העובדות הקבועות עליך, בדיוק כך ובלי שום שינוי במספרים: ${m[1].trim()}\n` : '';
  return [{
    role: 'system',
    content: `${facts}אל תייחס שום ציטוט לחז"ל, לגמרא, לרמב"ם, לרבי כלשהו או לכל ספר או אדם, אלא אם זה פסוק או משפט מפורסם שאתה בטוח בו במאה אחוז. אם אינך בטוח — אמור את הרעיון במילים שלך בלי לייחס. ענה ב־2–4 משפטים קצרים.\nמדי פעם, רק כשזה באמת מתאים רגשית, שלב בתחילת משפט סימון רגש קצר באנגלית בסוגריים מרובעים, למשל [laughs], [chuckles], [sighs], [thoughtful], [excited], [whispers], [warmly]. לכל היותר סימון אחד בתשובה, ובלי לכתוב עליו או להסביר אותו.`,
  }];
}

/** המודל החדש לא תמיד מכבד "עד 50 מילים" — חותכים בסוף משפט אחרי מספר המילים המותר */
function wordCount(t) { return String(t).trim().split(/\s+/).filter(Boolean).length; }
function trimToSentence(text, maxWords) {
  const t = String(text).trim();
  if (wordCount(t) <= maxWords) return t;
  const words = t.split(/(\s+)/);
  let out = '';
  let n = 0;
  for (const w of words) {
    out += w;
    if (w.trim()) n++;
    if (n >= maxWords && /[.!?…]["”׳]?$/.test(w.trim())) return out.trim();
    if (n >= maxWords + 25) break;
  }
  const lastEnd = Math.max(out.lastIndexOf('. '), out.lastIndexOf('? '), out.lastIndexOf('! '));
  return (lastEnd > 40 ? out.slice(0, lastEnd + 1) : out).trim();
}

export async function getAIResponse({ side, history, phase, virtualUser = null }) {
  const isIntro = history.length === 0 && !!virtualUser;
  const systemPrompt = buildSystemPrompt(side, virtualUser, isIntro);
  const messages = formatHistory(history, side);

  const logName = virtualUser ? virtualUser.username : side;
  // דמויות וירטואליות — יועץ/חבר: אפשר תשובות עשירות יותר
  const maxTok = virtualUser ? 600 : 200;
  // Claude כמוח הדמויות (אם יש מפתח) — עברית טבעית ופחות המצאות; בתקלה חוזרים ל־Groq
  if (claudeEnabled()) {
    try {
      const raw = await claudeComplete({
        max_tokens: maxTok,
        messages: [
          { role: 'system', content: systemPrompt },
          ...(messages.length > 0 ? messages : [{ role: 'user', content: 'שלום, ספר לי על עצמך.' }]),
          ...personaReminder(virtualUser),
        ],
      });
      const text = trimToSentence(raw, virtualUser ? 120 : 60);
      console.log(`[claude] ${CLAUDE_MODEL} OK — persona=${logName} — ${text.slice(0, 60)}...`);
      if (text) return text;
    } catch (e) {
      console.error('[claude] error — falling back to Groq:', e.status, e.message);
    }
  }
  console.log(`[groq] calling API — persona=${logName} phase=${phase} historyLen=${history.length} max_tokens=${maxTok}`);
  try {
    const response = await chatCompletionWithFallback(
      getClient(),
      {
        max_tokens: maxTok,
        ...(virtualUser ? { temperature: 0.4 } : {}),
        messages: [
          { role: 'system', content: systemPrompt },
          ...(messages.length > 0 ? messages : [{ role: 'user', content: 'שלום, ספר לי על עצמך.' }]),
        ...personaReminder(virtualUser),
        ],
      },
      'groq-turn',
    );
    const text = trimToSentence(response.choices[0].message.content.trim(), virtualUser ? 120 : 60);
    console.log(`[groq] response OK — ${text.slice(0, 60)}...`);
    return text;
  } catch (e) {
    console.error('[groq] API error:', e.status, e.message);
    throw e;
  }
}

export async function streamAIResponse({ side, history, phase, virtualUser = null }, onChunk) {
  const isIntro = history.length === 0 && !!virtualUser;
  const systemPrompt = buildSystemPrompt(side, virtualUser, isIntro);
  const messages = formatHistory(history, side);

  const logName = virtualUser ? virtualUser.username : side;
  const maxTokStream = virtualUser ? 600 : 200;
  if (claudeEnabled()) {
    let sent = '';
    try {
      const maxW = virtualUser ? 120 : 60;
      for await (const delta of claudeStream({
        max_tokens: maxTokStream,
        messages: [
          { role: 'system', content: systemPrompt },
          ...(messages.length > 0 ? messages : [{ role: 'user', content: 'שלום, ספר לי על עצמך.' }]),
          ...personaReminder(virtualUser),
        ],
      })) {
        sent += delta;
        await onChunk(delta);
        const n = wordCount(sent);
        if (n >= maxW && /[.!?…]\s*$/.test(sent)) break;
        if (n >= maxW + 25) { sent = trimToSentence(sent, maxW); break; }
      }
      console.log(`[claude] ${CLAUDE_MODEL} stream OK — persona=${logName} — ${sent.length} chars`);
      if (sent.trim()) return sent.trim();
    } catch (e) {
      console.error('[claude] stream error:', e.status, e.message);
      if (sent.trim()) return sent.trim(); // חלק כבר נשלח למשתמש — לא מתחילים מחדש
    }
  }
  console.log(`[groq] STREAM START — persona=${logName} phase=${phase} historyLen=${history.length} max_tokens=${maxTokStream}`);
  const stream = await streamCompletionWithFallback(
    getClient(),
    {
      max_tokens: maxTokStream,
      ...(virtualUser ? { temperature: 0.4 } : {}),
      messages: [
        { role: 'system', content: systemPrompt },
        ...(messages.length > 0 ? messages : [{ role: 'user', content: 'שלום, ספר לי על עצמך.' }]),
        ...personaReminder(virtualUser),
      ],
    },
    'groq-stream',
  );
  let fullText = '';
  let chunkCount = 0;
  console.log(`[groq] Starting to iterate chunks...`);
  const maxWords = virtualUser ? 120 : 60;
  for await (const chunk of stream) {
    const delta = chunk.choices?.[0]?.delta?.content || '';
    if (delta) {
      chunkCount++;
      fullText += delta;
      await onChunk(delta);
      // תשובה קצרה: עוצרים בסוף המשפט שאחרי מגבלת המילים
      const n = wordCount(fullText);
      if (n >= maxWords && /[.!?…]\s*$/.test(fullText)) break;
      if (n >= maxWords + 25) { fullText = trimToSentence(fullText, maxWords); break; }
    }
  }
  console.log(`[groq] stream FINISHED — ${chunkCount} chunks, ${fullText.length} total chars`);
  return fullText.trim();
}

function formatHistory(messages, aiSide) {
  return messages.map(m => ({
    role: m.side === aiSide ? 'assistant' : 'user',
    content: m.content || `[הודעה קולית - ${m.duration || '?'} שניות]`,
  }));
}

export async function generateDebateSummary(messages) {
  const transcript = messages
    .map(m => `${m.side === 'believer' ? 'מאמין' : 'אתאיסט'}: ${m.content || '[הודעה קולית]'}`)
    .join('\n');

  const response = await chatCompletionWithFallback(
    getClient(),
    {
      max_tokens: 200,
      messages: [{
        role: 'user',
        content: `בהינתן תמליל הדיון הבא, חלץ 3-4 תגיות מפתח בעברית וכתוב סיכום של 2 משפטים בעברית.
החזר JSON בלבד: { "tags": [], "summary": "" }

תמליל:
${transcript}`,
      }],
    },
    'groq-summary',
  );

  try {
    const text = response.choices[0].message.content.trim();
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    return jsonMatch ? JSON.parse(jsonMatch[0]) : { tags: ['דיון'], summary: 'דיון בנושא אמונה ואתאיזם.' };
  } catch {
    return { tags: ['דיון'], summary: 'דיון בנושא אמונה ואתאיזם.' };
  }
}
