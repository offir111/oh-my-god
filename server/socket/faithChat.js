/**
 * צ'אט דת ואמונה: נוכחות בזמן אמת, חדר ציבורי ושיחות ישירות (מספר שיחות פרטיות במקביל).
 */
import { v4 as uuid } from 'uuid';
import Groq from 'groq-sdk';
import { chatCompletionWithFallback } from '../lib/groqChat.js';

/** משתתפים בדיבור + ברשימת מחוברים (נוכחות) */
const ROOM = 'faith-chat-public';
/** צופים + משתתפים — מקבלים הודעות ציבוריות בלי להיות בלובי */
const ROOM_VIEW = 'faith-chat-public-view';
const MAX_TEXT = 2000;
const MAX_NAME = 40;
const MIN_INTERVAL_PUBLIC = 700;
const MIN_INTERVAL_DM = 350;
const MAX_CONCURRENT_DM_PER_USER = 8;

/* ─── בוטים וירטואליים ───────────────────────────────────────────── */

const BOTS = [
  {
    socketId: 'bot:שרה_כהן',
    displayName: 'שרה כהן',
    color: '#f9a8d4',
    gender: 'female',
    joinedAt: Date.now() - 1000 * 60 * 30,
    systemPrompt:
      'את שרה כהן, אישה פשוטה ודתייה מבני ברק, אמא לחמישה, מאמינה בלב שלם. '
      + 'את מדברת כמו בשיחה עם שכנים: חמה, פשוטה, מהלב, לפעמים אומרת "ברוך השם" או "בעזרת השם".',
  },
  {
    socketId: 'bot:ניר_גולן',
    displayName: 'ניר גולן',
    color: '#93c5fd',
    gender: 'male',
    joinedAt: Date.now() - 1000 * 60 * 45,
    systemPrompt:
      'אתה ניר גולן, בחור חילוני מתל אביב, אתאיסט, עובד בהייטק, אוהב לעקוץ בחיוך. '
      + 'אתה מדבר כמו חבר בבר: פשוט, קליל, קצת ציני, אבל בלי לזלזל באף אחד.',
  },
  {
    socketId: 'bot:יעקב_מזרחי',
    displayName: 'יעקב מזרחי',
    color: '#86efac',
    gender: 'male',
    joinedAt: Date.now() - 1000 * 60 * 20,
    systemPrompt:
      'אתה יעקב מזרחי, מסורתי מבאר שבע, נהג מונית, קידוש בשישי ובית כנסת בחגים. '
      + 'אתה מדבר כמו ישראלי פשוט וחם: "אחי", "וואלה", סיפורים מסבתא ומהבית.',
  },
  {
    socketId: 'bot:סיוון',
    displayName: 'סיוון',
    color: '#fda4af',
    gender: 'female',
    joinedAt: Date.now() - 1000 * 60 * 12,
    systemPrompt:
      'את סיוון, אתאיסטית מחיפה, מורה ליוגה, גדלה בבית חילוני לגמרי. '
      + 'את מדברת קליל וישיר, עם חיוך, אוהבת לשאול "אבל למה?", ותמיד מכבדת אנשים מאמינים.',
  },
  {
    socketId: 'bot:חני',
    displayName: 'חני',
    color: '#c4b5fd',
    gender: 'female',
    joinedAt: Date.now() - 1000 * 60 * 8,
    systemPrompt:
      'את חני, חרדית מירושלים, אמא לשמונה, גננת. '
      + 'את מדברת בחום ובפשטות: "בלי עין הרע", "בעזרת השם", "אצלנו בבית", ומספרת על הרבי ועל השבת.',
  },
];

const BOT_IDS = new Set(BOTS.map(b => b.socketId));

function isBotId(socketId) {
  return BOT_IDS.has(socketId);
}

function getGroqClient() {
  const key = process.env.GROQ_API_KEY;
  if (!key) return null;
  try { return new Groq({ apiKey: key }); } catch { return null; }
}

function looksLikeQuestion(text) {
  if (!text) return false;
  if (text.endsWith('?')) return true;
  const triggers = ['מה ', 'למה ', 'איך ', 'האם ', 'מדוע ', 'כיצד ', 'מי ', 'מתי ', 'כמה '];
  return triggers.some(w => text.includes(w));
}

async function generateBotReply(bot, questionText, isDm = false) {
  const groq = getGroqClient();
  const style = ' כתוב/כתבי בעברית מדוברת ופשוטה, כמו הודעת וואטסאפ: משפט אחד או שניים קצרים, בלי מושגים אקדמיים, לכל היותר אימוג\'י אחד.';
  const sysPrompt = isDm
    ? bot.systemPrompt + style + ' זו שיחה פרטית — קצת יותר אישי/ת.'
    : bot.systemPrompt + style;
  if (groq) {
    try {
      const res = await chatCompletionWithFallback(
        groq,
        {
          messages: [
            { role: 'system', content: sysPrompt },
            { role: 'user', content: questionText },
          ],
          max_tokens: 100,
          temperature: 0.85,
        },
        'faith-bot',
      );
      const reply = res.choices?.[0]?.message?.content?.trim();
      if (reply) return reply;
    } catch (e) {
      console.error('[faith-bot] Groq error:', e?.message);
    }
  }
  return isDm ? 'מעניין, ספר/י לי עוד...' : 'שאלה מעניינת שכדאי לחשוב עליה! 🤔';
}

/* ─── שיחה ציבורית חיה בין הבוטים ───────────────────────────────── */

/** נושאי פתיחה שמזמינים גולשים להצטרף */
const CONVERSATION_STARTERS = [
  'מה כל אחד עושה בשבת',
  'האם אתם מאמינים באלוהים, ככה בפשטות',
  'סיפורים מסבתא על ניסים',
  'ארוחת ליל הסדר אצל כל אחד',
  'האם תפילה עוזרת',
  'איך עם ישראל שרד כל השנים',
  'מעמד הר סיני — קרה או סיפור',
  'מה עושים ביום כיפור',
  'קידוש בשישי — מסורת או אמונה',
  'למה קורים דברים רעים לאנשים טובים',
  'בית כנסת — הולכים או לא',
  'כשרות — שומרים או לא',
];

const FALLBACK_LINES = {
  'bot:שרה_כהן': [
    'ברוך השם, אצלנו הכל טוב 😊',
    'אני גדלתי על זה, אצלי אין ספק.',
    'בשבת אצלנו כל המשפחה ביחד, אין כמו זה.',
    'מה אתם אומרים, חברים?',
  ],
  'bot:ניר_גולן': [
    'נו באמת, אני צריך הוכחה 😄',
    'אצלי שבת זה ים ומנגל.',
    'מכבד, אבל לא משתכנע.',
    'מישהו פה חושב כמוני?',
  ],
  'bot:יעקב_מזרחי': [
    'וואלה, אני באמצע, קידוש בשישי וזהו.',
    'סבתא שלי הייתה אומרת: הכל מלמעלה.',
    'אחי, אצלנו לא מתווכחים, אוכלים 😂',
    'מה איתכם, חבר\'ה?',
  ],
  'bot:סיוון': [
    'אצלי שבת זה טיול בכרמל 😊',
    'אבל למה צריך אלוהים בשביל להיות טוב?',
    'מכבדת מאוד, פשוט לא מרגישה את זה.',
    'מה אתם חושבים?',
  ],
  'bot:חני': [
    'בלי עין הרע, אצלנו שבת זה הכי יפה.',
    'אצלנו בבית הכל עם אמונה, ברוך השם.',
    'הרבי תמיד אומר: מי שמאמין לא מפחד.',
    'בעזרת השם יהיה טוב לכולם 🙏',
  ],
};

function pickFallback(bot) {
  const arr = FALLBACK_LINES[bot.socketId] || ['מעניין 🤔'];
  return arr[Math.floor(Math.random() * arr.length)];
}

function cleanBotText(t, bot) {
  let out = String(t || '').trim();
  out = out.replace(/^["'״׳]+|["'״׳]+$/g, '').trim();
  const prefix = `${bot.displayName}:`;
  if (out.startsWith(prefix)) out = out.slice(prefix.length).trim();
  if (out.length > 200) out = out.slice(0, 197).replace(/\s+\S*$/, '') + '…';
  return out;
}

/**
 * @param {object} bot
 * @param {{displayName:string,text:string}[]} recent — הודעות אחרונות בציבורי
 * @param {string} instruction — מה הבוט צריך לעשות עכשיו
 */
async function generateBotLineWithContext(bot, recent, instruction, detailed = false) {
  const groq = getGroqClient();
  if (!groq) return pickFallback(bot);
  const transcript = recent
    .slice(-10)
    .map(m => `${m.displayName}: ${String(m.text || '').slice(0, 220)}`)
    .join('\n');
  try {
    const res = await chatCompletionWithFallback(
      groq,
      {
        messages: [
          {
            role: 'system',
            content:
              bot.systemPrompt
              + ' זו שיחת חולין קלילה בצ\'אט, בין אנשים פשוטים — לא דיון של פרופסורים. שרה (דתייה), ניר (אתאיסט), יעקב (מסורתי), סיוון (אתאיסטית) וחני (חרדית) מכירים אחד את השני. '
              + 'כללים: עברית מדוברת ופשוטה בלבד. בלי מושגים מדעיים או אקדמיים, בלי מטאפורות של מחשבים, בלי ציטוטי פסוקים ארוכים. '
              + (detailed
                ? 'הפעם מותר קצת יותר: עד 2 משפטים קצרים (עד 25 מילים בסך הכל). '
                : 'הודעה קצרה מאוד: משפט אחד, עד 12 מילים, כמו הודעת וואטסאפ. ')
              + 'לכל היותר אימוג\'י אחד, ורק לפעמים. אל תפתח/י כל הודעה ב"היי" או בשם של מישהו. '
              + 'החזר/י רק את הטקסט של ההודעה — בלי שם בהתחלה, בלי מירכאות.',
          },
          {
            role: 'user',
            content: (transcript ? `השיחה עד עכשיו:\n${transcript}\n\n` : '') + instruction,
          },
        ],
        max_tokens: detailed ? 90 : 50,
        temperature: 0.9,
      },
      'faith-bot-ctx',
    );
    const reply = cleanBotText(res.choices?.[0]?.message?.content, bot);
    if (reply) return reply;
  } catch (e) {
    console.error('[faith-bot] ctx error:', e?.message);
  }
  return pickFallback(bot);
}

/* ─── עזר ────────────────────────────────────────────────────────── */

/** מפתח חדר מאינדוקס מאוגד — אחוזת לכל זוג משתמשים */
function dmRoomName(a, b) {
  const [x, y] = [a, b].sort();
  return `faith-dm:${x}:${y}`;
}

/** @returns {Map<string, string>} */
function getFaithDmPartnerToRoom(socket) {
  if (!socket.data.faithDmByPartner) socket.data.faithDmByPartner = new Map();
  return socket.data.faithDmByPartner;
}

/** היסטוריית צ׳אט ציבורי בזיכרון — עד שעה אחורה */
const PUBLIC_HISTORY_TTL_MS = 60 * 60 * 1000;
const PUBLIC_HISTORY_MAX = 600;

function getFaithChatModeratorSecret() {
  const s = typeof process.env.FAITH_CHAT_MOD_SECRET === 'string' ? process.env.FAITH_CHAT_MOD_SECRET.trim() : '';
  return s.length >= 8 ? s : '';
}

function getFaithChatModeratorUsernameLc() {
  const u = typeof process.env.FAITH_CHAT_MOD_USERNAME === 'string' ? process.env.FAITH_CHAT_MOD_USERNAME.trim() : '';
  return u.length >= 2 ? u.toLowerCase() : 'omg';
}

function isModeratorByConfiguredUsername(displayName, loginClaim, modUserLc) {
  if (!modUserLc || typeof loginClaim !== 'string' || !loginClaim.trim()) return false;
  const claimLc = loginClaim.trim().toLowerCase();
  const nameLc = typeof displayName === 'string' ? displayName.trim().toLowerCase() : '';
  return claimLc === modUserLc && nameLc === modUserLc;
}

/** @type {{ id: string, fromSocketId: string, displayName: string, text: string, ts: number, color?: string }[]} */
let publicHistoryBuffer = [];

function prunePublicHistoryBuffer() {
  const cutoff = Date.now() - PUBLIC_HISTORY_TTL_MS;
  publicHistoryBuffer = publicHistoryBuffer.filter(m => m.ts >= cutoff);
  if (publicHistoryBuffer.length > PUBLIC_HISTORY_MAX) {
    publicHistoryBuffer = publicHistoryBuffer.slice(-PUBLIC_HISTORY_MAX);
  }
}

function pushPublicHistory(msg) {
  publicHistoryBuffer.push(msg);
  prunePublicHistoryBuffer();
}

function emitFaithPublicSystem(io, systemType, displayName) {
  const safe =
    typeof displayName === 'string' && displayName.trim()
      ? displayName.trim().slice(0, MAX_NAME)
      : 'אורח';
  const texts = {
    join: `${safe} התחבר/ה לצ'אט`,
    leave: `${safe} עזב/ה את הצ'אט`,
    disconnect: `${safe} נותק/ה מהצ'אט`,
  };
  if (!texts[systemType]) return;
  const payload = {
    id: uuid(),
    kind: 'system',
    systemType,
    displayName: safe,
    text: texts[systemType],
    ts: Date.now(),
  };
  io.to(ROOM_VIEW).emit('FAITH_CHAT_SYSTEM', payload);
}

function getPublicHistorySnapshot() {
  prunePublicHistoryBuffer();
  return publicHistoryBuffer.map(m => ({ ...m }));
}

function sanitizeFaithMessageColor(raw) {
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim();
  if (/^#[0-9A-Fa-f]{6}$/.test(s)) return s;
  if (/^#[0-9A-Fa-f]{3}$/.test(s)) return s;
  return undefined;
}

function closeFaithDmOne(io, socket, partnerId, partnerReason) {
  const myMap = getFaithDmPartnerToRoom(socket);
  const room = myMap.get(partnerId);
  if (!room) return;
  socket.leave(room);
  myMap.delete(partnerId);
  const partner = io.sockets.sockets.get(partnerId);
  if (partner) {
    const pMap = getFaithDmPartnerToRoom(partner);
    if (pMap.get(socket.id) === room) {
      partner.leave(room);
      pMap.delete(socket.id);
    }
    partner.emit('FAITH_DM_ENDED', { reason: partnerReason, partnerSocketId: socket.id });
  }
}

export function registerFaithChat(io) {
  const modSecretConfigured = getFaithChatModeratorSecret();
  const modUsernameLc = getFaithChatModeratorUsernameLc();
  const lastPublic = new Map();
  const lastDmPair = new Map();
  /** @type {Map<string, { displayName: string, joinedAt: number }>} */
  const presence = new Map();

  /* ── הכנס בוטים לנוכחות מייד עם ההפעלה ── */
  for (const bot of BOTS) {
    presence.set(bot.socketId, { displayName: bot.displayName, joinedAt: bot.joinedAt });
  }

  /** מגביל תגובות בוטים לגולשים */
  let lastBotReplyAt = 0;
  let botReplyPending = false;
  let lastPublicActivityAt = 0;
  let lastAmbientSpeaker = '';
  let ambientBusy = false;
  let currentTopic = '';
  /** @type {Map<string, number>} */
  const greetedAt = new Map();
  /** כמה הודעות רצופות ומהירות לשלוח (פתיחת שיחה כשגולש נכנס לצ'אט שקט) */
  let ambientBurst = 0;
  /** כל הודעה עשירית של הבוטים — קצת מפורטת יותר */
  let botMsgCounter = 0;
  let topicStartedAt = 0;

  function realUsersInLobby() {
    let n = 0;
    for (const id of presence.keys()) if (!isBotId(id)) n += 1;
    return n;
  }

  /** שיחה חיה בין שרה, ניר ויעקב — רק כשיש גולש אמיתי בצ'אט */
  setInterval(async () => {
    try {
      if (ambientBusy || botReplyPending) return;
      if (realUsersInLobby() === 0) return;
      const now = Date.now();
      const gap = ambientBurst > 0 ? 5500 + Math.random() * 3500 : 28000 + Math.random() * 30000;
      if (now - lastPublicActivityAt < gap) return;
      ambientBusy = true;
      const recent = getPublicHistorySnapshot().filter(m => m.kind !== 'system');
      const needNewTopic = !currentTopic || now - topicStartedAt > 8 * 60 * 1000 || recent.length === 0;
      const choices = BOTS.filter(b => b.socketId !== lastAmbientSpeaker);
      const bot = choices[Math.floor(Math.random() * choices.length)];
      let instruction;
      if (needNewTopic) {
        currentTopic = CONVERSATION_STARTERS[Math.floor(Math.random() * CONVERSATION_STARTERS.length)];
        topicStartedAt = now;
        instruction = `פתח/י בקלילות שיחה על: ${currentTopic}. משהו כמו "מזמן לא דיברנו על..." או שאלה פשוטה לחבר'ה.`;
      } else {
        instruction = `תגיב/י בקצרה למה שנאמר אחרון, לפי האופי שלך — הסכמה, עקיצה קלה, "אני גדלתי על זה", או שאלה פשוטה. מדי פעם אפשר לשאול מה חושבים הגולשים.`;
      }
      botMsgCounter += 1;
      const line = await generateBotLineWithContext(bot, recent, instruction, botMsgCounter % 10 === 0);
      if (realUsersInLobby() > 0 && !botReplyPending) {
        emitBotMessage(bot, line);
        lastAmbientSpeaker = bot.socketId;
        if (ambientBurst > 0) ambientBurst -= 1;
      }
    } catch (e) {
      console.error('[faith-bot] ambient error:', e?.message);
    } finally {
      ambientBusy = false;
    }
  }, 9000);

  function listUsers() {
    return [...presence.entries()].map(([socketId, v]) => ({
      socketId,
      displayName: v.displayName,
      joinedAt: v.joinedAt,
    }));
  }

  function broadcastPresence() {
    io.to(ROOM_VIEW).emit('FAITH_PRESENCE_LIST', { users: listUsers() });
  }

  function dmThrottleOk(senderId, partnerId, now, minGap) {
    const k = `${senderId}:${partnerId}`;
    const prev = lastDmPair.get(k) || 0;
    if (now - prev < minGap) return false;
    lastDmPair.set(k, now);
    return true;
  }

  /** שלח הודעת בוט לציבור */
  function emitBotMessage(bot, text) {
    lastPublicActivityAt = Date.now();
    const payload = {
      id: uuid(),
      fromSocketId: bot.socketId,
      displayName: bot.displayName,
      text,
      ts: Date.now(),
      color: bot.color,
    };
    pushPublicHistory(payload);
    io.to(ROOM_VIEW).emit('FAITH_CHAT_MESSAGE', payload);
  }

  io.on('connection', socket => {
    socket.data.faithDmByPartner = new Map();
    socket.data.faithBlockIncomingPm = false;
    socket.data.faithChatModerator = false;
    socket.data.faithChatModSecretOk = false;
    socket.data.faithModeratorLoginClaim = '';

    socket.on('FAITH_PUBLIC_WATCH', () => {
      socket.join(ROOM_VIEW);
      socket.emit('FAITH_PUBLIC_HISTORY', { messages: getPublicHistorySnapshot() });
    });

    socket.on('FAITH_PUBLIC_UNWATCH', () => {
      socket.leave(ROOM_VIEW);
    });

    socket.on(
      'FAITH_CHAT_JOIN',
      ({ displayName, moderatorSecret, moderatorLoginUsername } = {}) => {
        let name = typeof displayName === 'string' ? displayName.trim().slice(0, MAX_NAME) : '';
        if (!name) name = 'אורח';
        const modSecret =
          Boolean(modSecretConfigured) &&
          typeof moderatorSecret === 'string' &&
          moderatorSecret === modSecretConfigured;
        const loginClaim =
          typeof moderatorLoginUsername === 'string' ? moderatorLoginUsername.trim().slice(0, MAX_NAME) : '';
        socket.data.faithChatModSecretOk = modSecret;
        socket.data.faithModeratorLoginClaim = loginClaim;
        const modByUser = isModeratorByConfiguredUsername(name, loginClaim, modUsernameLc);
        socket.data.faithChatModerator = Boolean(modSecret || modByUser);
        presence.set(socket.id, { displayName: name, joinedAt: Date.now() });
        socket.join(ROOM);
        socket.join(ROOM_VIEW);
        broadcastPresence();
        socket.emit('FAITH_SOCKET_ID', { socketId: socket.id });
        socket.emit('FAITH_PUBLIC_HISTORY', { messages: getPublicHistorySnapshot() });
        socket.emit('FAITH_MODERATOR_STATUS', { active: socket.data.faithChatModerator });
        emitFaithPublicSystem(io, 'join', name);

        /* ── שרה מברכת יוזר אמיתי — פעם אחת בחצי שעה לכל שם (בלי הצפה בהתחברויות חוזרות) ── */
        const sarah = BOTS.find(b => b.gender === 'female');
        const greetKey = name.toLowerCase();
        const lastGreet = greetedAt.get(greetKey) || 0;
        /* השיחה בין הבוטים מתחילה תוך כמה שניות מכניסת גולש לצ'אט שקט */
        if (Date.now() - lastPublicActivityAt > 30000) lastPublicActivityAt = Date.now() - 20000;
        {
          const tenMin = Date.now() - 10 * 60 * 1000;
          const recentBot = getPublicHistorySnapshot().filter(m => isBotId(m.fromSocketId) && m.ts >= tenMin).length;
          if (recentBot < 3) ambientBurst = Math.max(ambientBurst, 4);
        }
        if (sarah && Date.now() - lastGreet > 30 * 60 * 1000) {
          greetedAt.set(greetKey, Date.now());
          const delay = 2200 + Math.random() * 2000;
          setTimeout(() => {
            if (!presence.has(socket.id)) return; // יצא לפני הברכה
            const greet = `היי ${name}, מה נשמע? 😊`;
            emitBotMessage(sarah, greet);
            lastPublicActivityAt = Date.now() - 22000;
          }, delay);
        }
      },
    );

    socket.on('FAITH_UPDATE_DISPLAY_NAME', ({ displayName } = {}) => {
      const cur = presence.get(socket.id);
      if (!cur) return;
      let name = typeof displayName === 'string' ? displayName.trim().slice(0, MAX_NAME) : '';
      if (!name) name = 'אורח';
      cur.displayName = name;
      if (!socket.data.faithChatModSecretOk) {
        socket.data.faithChatModerator = isModeratorByConfiguredUsername(
          name,
          socket.data.faithModeratorLoginClaim,
          modUsernameLc,
        );
        socket.emit('FAITH_MODERATOR_STATUS', { active: socket.data.faithChatModerator });
      }
      broadcastPresence();
    });

    socket.on('FAITH_BLOCK_INCOMING_PM', ({ block } = {}) => {
      if (!presence.has(socket.id)) return;
      socket.data.faithBlockIncomingPm = !!block;
    });

    socket.on('FAITH_MODERATOR_DELETE_PUBLIC', ({ messageId } = {}) => {
      if (!socket.data.faithChatModerator) return;
      if (typeof messageId !== 'string' || messageId.length < 4 || messageId.length > 128) return;
      publicHistoryBuffer = publicHistoryBuffer.filter(m => m.id !== messageId);
      io.to(ROOM_VIEW).emit('FAITH_PUBLIC_MESSAGE_DELETED', { messageId });
    });

    socket.on('FAITH_MODERATOR_DELETE_DM', ({ messageId, roomId } = {}) => {
      if (!socket.data.faithChatModerator) return;
      if (typeof messageId !== 'string' || messageId.length < 4 || messageId.length > 128) return;
      if (typeof roomId !== 'string' || !roomId.startsWith('faith-dm:')) return;
      io.to(roomId).emit('FAITH_DM_MESSAGE_DELETED', { messageId });
    });

    socket.on('FAITH_CHAT_MESSAGE', ({ text, color } = {}) => {
      if (!presence.has(socket.id)) return;
      const t = typeof text === 'string' ? text.trim() : '';
      if (!t || t.length > MAX_TEXT) return;
      const now = Date.now();
      const prev = lastPublic.get(socket.id) || 0;
      if (now - prev < MIN_INTERVAL_PUBLIC) return;
      lastPublic.set(socket.id, now);
      const meta = presence.get(socket.id);
      const c = sanitizeFaithMessageColor(color);
      const payload = {
        id: uuid(),
        fromSocketId: socket.id,
        displayName: meta.displayName,
        text: t.slice(0, MAX_TEXT),
        ts: now,
        ...(c ? { color: c } : {}),
      };
      pushPublicHistory(payload);
      io.to(ROOM_VIEW).emit('FAITH_CHAT_MESSAGE', payload);

      lastPublicActivityAt = now;

      /* ── גולש כתב בציבורי — אחד מהבוטים עונה לו בשמו, בצורה טבעית ומכבדת ── */
      if (!isBotId(socket.id) && !botReplyPending && now - lastBotReplyAt > 6000) {
        lastBotReplyAt = now;
        botReplyPending = true;
        const userName = meta.displayName;
        const lc = t;
        /* מי עונה: מי שפנו אליו בשם, אחרת לפי התוכן */
        let bot = BOTS.find(b => lc.includes(b.displayName.split(' ')[0]));
        if (!bot) {
          const byId = id => BOTS.find(b => b.socketId === id);
          const pick2 = (x, y) => (Math.random() < 0.5 ? byId(x) : byId(y)) || BOTS[0];
          /* שאלה של ספקן — עונה מאמינה; שאלה על אמונה — עונה אתאיסט/ית */
          if (/אתאיס|מדע|ראיה|ראיות|הוכח|אבולוצ/.test(lc)) bot = pick2('bot:שרה_כהן', 'bot:חני');
          else if (/אלוה|ה'|אמונה|תורה|דתי/.test(lc)) bot = pick2('bot:ניר_גולן', 'bot:סיוון');
          else bot = BOTS[Math.floor(Math.random() * BOTS.length)];
        }
        const delay = 2500 + Math.random() * 3000;
        setTimeout(async () => {
          try {
            const recent = getPublicHistorySnapshot().filter(m => m.kind !== 'system');
            const reply = await generateBotLineWithContext(
              bot,
              recent,
              `${userName} (גולש/ת) כתב/ה עכשיו: «${lc.slice(0, 400)}». `
              + `ענה/י ל${userName} בקצרה, בחום ובכבוד, כמו חבר בצ'אט — אפשר לפנות בשם פעם אחת. אם מתאים, שאלה קצרה בחזרה.`,
            );
            emitBotMessage(bot, reply);
            lastAmbientSpeaker = bot.socketId;
          } finally {
            botReplyPending = false;
          }
        }, delay);
      }
    });

    socket.on('FAITH_DM_OPEN', ({ targetSocketId } = {}) => {
      if (!presence.has(socket.id) || typeof targetSocketId !== 'string') return;
      if (targetSocketId === socket.id) return;
      if (!presence.has(targetSocketId)) return;

      /* DM עם בוט — חדר וירטואלי */
      if (isBotId(targetSocketId)) {
        const myMap = getFaithDmPartnerToRoom(socket);
        if (myMap.has(targetSocketId)) {
          socket.emit('FAITH_DM_OPENED', {
            roomId: myMap.get(targetSocketId),
            partnerSocketId: targetSocketId,
            partnerName: presence.get(targetSocketId)?.displayName,
          });
          return;
        }
        if (myMap.size >= MAX_CONCURRENT_DM_PER_USER) {
          socket.emit('FAITH_DM_ERROR', {
            message: `הגעת למקסימום שיחות פרטיות (${MAX_CONCURRENT_DM_PER_USER}).`,
            targetSocketId,
          });
          return;
        }
        const botRoom = dmRoomName(socket.id, targetSocketId);
        socket.join(botRoom);
        myMap.set(targetSocketId, botRoom);
        socket.emit('FAITH_DM_OPENED', {
          roomId: botRoom,
          partnerSocketId: targetSocketId,
          partnerName: presence.get(targetSocketId)?.displayName,
        });
        return;
      }

      const target = io.sockets.sockets.get(targetSocketId);
      if (!target || !target.rooms?.has(ROOM)) return;

      const myMap = getFaithDmPartnerToRoom(socket);
      if (myMap.has(targetSocketId)) {
        const roomExisting = myMap.get(targetSocketId);
        socket.emit('FAITH_DM_OPENED', {
          roomId: roomExisting,
          partnerSocketId: targetSocketId,
          partnerName: presence.get(targetSocketId).displayName,
        });
        return;
      }

      if (target.data.faithBlockIncomingPm) {
        socket.emit('FAITH_DM_ERROR', {
          message: 'לא ניתן לפתוח שיחה — המשתמש חוסם פניות פרטיות.',
          targetSocketId,
        });
        return;
      }

      if (myMap.size >= MAX_CONCURRENT_DM_PER_USER) {
        socket.emit('FAITH_DM_ERROR', {
          message: `הגעת למקסימום שיחות פרטיות (${MAX_CONCURRENT_DM_PER_USER}). סגור אחת לפני שנוספת.`,
          targetSocketId,
        });
        return;
      }

      const tMap = getFaithDmPartnerToRoom(target);
      if (tMap.size >= MAX_CONCURRENT_DM_PER_USER) {
        socket.emit('FAITH_DM_ERROR', { message: 'המשתמש השני בשיחות פרטיות מלאות — נסה שוב מאוחר יותר.', targetSocketId });
        return;
      }

      const room = dmRoomName(socket.id, targetSocketId);
      socket.join(room);
      target.join(room);
      myMap.set(targetSocketId, room);
      tMap.set(socket.id, room);

      socket.emit('FAITH_DM_OPENED', {
        roomId: room,
        partnerSocketId: targetSocketId,
        partnerName: presence.get(targetSocketId).displayName,
      });
      target.emit('FAITH_DM_OPENED', {
        roomId: room,
        partnerSocketId: socket.id,
        partnerName: presence.get(socket.id).displayName,
      });
    });

    socket.on('FAITH_DM_MESSAGE', ({ text, partnerSocketId, color } = {}) => {
      if (!presence.has(socket.id)) return;
      if (typeof partnerSocketId !== 'string') {
        socket.emit('FAITH_DM_ERROR', { message: 'בחר שיחה פרטית לפני השליחה.' });
        return;
      }
      const room = getFaithDmPartnerToRoom(socket).get(partnerSocketId);
      if (!room) {
        socket.emit('FAITH_DM_ERROR', {
          message: 'שיחה פרטית לא פעלה — סגרו ובחרו משתמש שוב.',
          targetSocketId: partnerSocketId,
        });
        return;
      }
      const t = typeof text === 'string' ? text.trim() : '';
      if (!t || t.length > MAX_TEXT) return;
      const now = Date.now();
      if (!dmThrottleOk(socket.id, partnerSocketId, now, MIN_INTERVAL_DM)) return;
      const meta = presence.get(socket.id);
      const c = sanitizeFaithMessageColor(color);
      const dmPayload = {
        id: uuid(),
        roomId: room,
        fromSocketId: socket.id,
        displayName: meta.displayName,
        text: t.slice(0, MAX_TEXT),
        ts: now,
        ...(c ? { color: c } : {}),
      };
      io.to(room).emit('FAITH_DM_MESSAGE', dmPayload);

      /* תגובת בוט אוטומטית בDM */
      if (isBotId(partnerSocketId)) {
        const bot = BOTS.find(b => b.socketId === partnerSocketId);
        if (bot) {
          const msgText = t;
          const delay = 1500 + Math.random() * 3000;
          setTimeout(async () => {
            const reply = await generateBotReply(bot, msgText, true);
            const botPayload = {
              id: uuid(),
              roomId: room,
              fromSocketId: bot.socketId,
              displayName: bot.displayName,
              text: reply,
              ts: Date.now(),
              color: bot.color,
            };
            io.to(room).emit('FAITH_DM_MESSAGE', botPayload);
          }, delay);
        }
      }
    });

    socket.on('FAITH_DM_TYPING', ({ typing, partnerSocketId } = {}) => {
      if (!presence.has(socket.id)) return;
      if (typeof partnerSocketId !== 'string') return;
      const room = getFaithDmPartnerToRoom(socket).get(partnerSocketId);
      if (!room) return;
      socket.to(room).emit('FAITH_DM_TYPING', {
        fromSocketId: socket.id,
        partnerSocketId: socket.id,
        typing: !!typing,
      });
    });

    socket.on('FAITH_DM_LEAVE', ({ partnerSocketId } = {}) => {
      if (typeof partnerSocketId !== 'string') return;
      const myMap = getFaithDmPartnerToRoom(socket);
      if (!myMap.has(partnerSocketId)) return;
      closeFaithDmOne(io, socket, partnerSocketId, 'partner_left');
      socket.emit('FAITH_DM_ENDED', { reason: 'self_left', partnerSocketId });
    });

    socket.on('FAITH_CHAT_LEAVE', () => {
      const leaveName = presence.get(socket.id)?.displayName;
      const partners = [...getFaithDmPartnerToRoom(socket).keys()];
      for (const pid of partners) {
        closeFaithDmOne(io, socket, pid, 'partner_left');
        socket.emit('FAITH_DM_ENDED', { reason: 'lobby_left', partnerSocketId: pid });
      }
      socket.leave(ROOM);
      socket.data.faithChatModerator = false;
      socket.data.faithChatModSecretOk = false;
      socket.data.faithModeratorLoginClaim = '';
      socket.data.faithBlockIncomingPm = false;
      getFaithDmPartnerToRoom(socket).clear();
      presence.delete(socket.id);
      broadcastPresence();
      if (leaveName) emitFaithPublicSystem(io, 'leave', leaveName);
    });

    socket.on('disconnect', () => {
      const discName = presence.get(socket.id)?.displayName;
      lastPublic.delete(socket.id);
      for (const k of [...lastDmPair.keys()]) {
        const sep = k.indexOf(':');
        if (sep < 1) continue;
        const a = k.slice(0, sep);
        const b = k.slice(sep + 1);
        if (a === socket.id || b === socket.id) lastDmPair.delete(k);
      }
      socket.data.faithChatModerator = false;
      socket.data.faithChatModSecretOk = false;
      socket.data.faithModeratorLoginClaim = '';
      const partners = [...getFaithDmPartnerToRoom(socket).keys()];
      for (const pid of partners) {
        closeFaithDmOne(io, socket, pid, 'partner_disconnected');
      }
      getFaithDmPartnerToRoom(socket).clear();
      presence.delete(socket.id);
      broadcastPresence();
      if (discName) emitFaithPublicSystem(io, 'disconnect', discName);
    });
  });
}
