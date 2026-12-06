import { store, isValidTurn, advanceTurn, updateUserScore, saveSnapshot, isUsernameBlocked } from '../store/memory.js';
import { recordMessageTopics } from '../lib/topicTracking.js';
import { VIRTUAL_USERS, CONVERSATION_PERSONA_IDS } from '../data/virtualUsers.js';

// Lazy-load AI functions to prevent startup crash if groq-sdk has issues
async function getAIResponse(...args) {
  const mod = await import('../ai/claudeOpponent.js');
  return mod.getAIResponse(...args);
}
async function streamAIResponse(...args) {
  const mod = await import('../ai/claudeOpponent.js');
  return mod.streamAIResponse(...args);
}
async function generateDebateSummary(...args) {
  const mod = await import('../ai/claudeOpponent.js');
  return mod.generateDebateSummary(...args);
}

const TEXT_LIMIT = 5;
const VOICE_LIMIT = 5;

export function registerDebate(io) {
  io.on('connection', (socket) => {

    socket.on('REJOIN_DEBATE', ({ debateId, username, side }) => {
      const debate = store.debates.get(debateId);
      if (!debate || debate.phase === 'finished') return;
      if (!['believer', 'atheist'].includes(side)) return;
      if (isUsernameBlocked(username)) {
        socket.emit('MATCH_ERROR', { message: 'החשבון חסום. לפרטים ניתן לפנות דרך «צור קשר».' });
        return;
      }

      const participant = side === 'believer' ? debate.believer : debate.atheist;
      if (participant.username !== username || participant.socketId === 'ai') return;

      const profile = store.userScores.get(username);
      store.users.set(socket.id, {
        username,
        side,
        score: profile?.score || 0,
        voiceDebates: profile?.voiceDebates || 0,
        giftsReceived: profile?.giftsReceived || 0,
      });
      participant.socketId = socket.id;
      socket.join(debateId);
      socket.emit('DEBATE_REJOINED', { debateId });
      console.log(`[debate] ${username} rejoined ${debateId} as ${side}`);
    });

    // החלפת דמות ה־AI באמצע הדיון (הריבועים הקטנים מתחת לחלונית הדובר) — רק לדמות מאותה קבוצה
    socket.on('SWITCH_AI_PERSONA', ({ debateId, personaId }) => {
      const debate = store.debates.get(debateId);
      if (!debate || !debate.isAI || debate.phase === 'finished') return;
      const humanSide = debate.aiSide === 'believer' ? 'atheist' : 'believer';
      if (debate[humanSide]?.socketId !== socket.id) return;
      if (debate.isAITurn) return; // לא מחליפים באמצע תשובה של ה־AI
      const vu = VIRTUAL_USERS.find(u => u.id === personaId);
      if (!vu || !CONVERSATION_PERSONA_IDS.has(vu.id) || vu.side !== debate.aiSide) return;
      if (debate.virtualOpponent?.id === vu.id) return;
      debate.virtualOpponent = vu;
      debate[debate.aiSide].username = vu.displayName;
      io.to(debateId).emit('AI_PERSONA_CHANGED', { aiSide: debate.aiSide, username: vu.displayName });
      // הדמות החדשה מציגה את עצמה בקצרה (התור נשאר אצל המשתמש)
      const first = vu.displayName.split(' ')[0] === 'הרב' ? vu.displayName.split(' ').slice(0, 2).join(' ') : vu.displayName.split(' ')[0];
      const hiMsg = { side: debate.aiSide, content: `היי, כאן ${first}. ממשיכים מאיפה שעצרנו?`, timestamp: Date.now(), isAI: true };
      debate.textMessages.push(hiMsg);
      io.to(debateId).emit('TEXT_MESSAGE_RECEIVED', hiMsg);
      console.log(`[debate] ${debateId} AI persona switched to ${vu.displayName}`);
    });

    socket.on('SEND_TEXT_MESSAGE', async ({ debateId, content }) => {
      const debate = store.debates.get(debateId);
      console.log(`[debate] SEND_TEXT_MESSAGE debateId=${debateId} found=${!!debate} phase=${debate?.phase} validTurn=${debate ? isValidTurn(debate, socket.id, store) : 'n/a'} turn=${debate?.turn}`);
      if (!debate || debate.phase !== 'text') return;
      if (!content?.trim()) return;
      // שלב הטקסט בלי תורות: כל משתתף יכול לכתוב בכל רגע (רק משתתפים, לא צופים)
      const user = store.users.get(socket.id);
      if (!user || !['believer', 'atheist'].includes(user.side)) return;
      const side = user.side;
      if (debate[side]?.socketId !== socket.id) return;
      if (!debate.isAI && debate.textCount[side] >= TEXT_LIMIT) return;
      const msg = { side, content: content.trim().slice(0, 4000), timestamp: Date.now() };

      debate.textMessages.push(msg);
      debate.textCount[side]++;
      recordMessageTopics(store, msg.content);
      debate.turn = side === 'believer' ? 'atheist' : 'believer'; // לתצוגה בלבד — לא חוסם כתיבה

      io.to(debateId).emit('TEXT_MESSAGE_RECEIVED', msg);
      io.to(debateId).emit('TURN_CHANGED', { turn: debate.turn });

      // For AI debates — no phase transitions, infinite text chat
      if (!debate.isAI && debate.textCount.believer >= TEXT_LIMIT && debate.textCount.atheist >= TEXT_LIMIT) {
        await transitionToVoice(io, debate);
        return;
      }

      console.log(`[debate] after user message: isAI=${debate.isAI} isAITurn=${debate.isAITurn} — triggering AI=${debate.isAI && !debate.isAITurn}`);
      if (debate.isAI) {
        if (debate.isAITurn) {
          // ה־AI עדיין עונה — יענה גם על ההודעה החדשה מיד כשיסיים
          debate.aiNeedsReply = true;
        } else {
          console.log(`[debate] CALLING handleAITextTurn`);
          await handleAITextTurn(io, debate);
        }
      }
    });

    socket.on('SEND_VOICE_MESSAGE', async ({ debateId, audioB64, duration }) => {
      const debate = store.debates.get(debateId);
      if (!debate || debate.phase !== 'voice') return;
      if (!isValidTurn(debate, socket.id, store)) return;

      const user = store.users.get(socket.id);
      const side = user.side;
      const msg = { side, audioB64, duration: duration || 0, timestamp: Date.now() };

      debate.voiceMessages.push(msg);
      debate.voiceCount[side]++;
      advanceTurn(debate);

      io.to(debateId).emit('VOICE_MESSAGE_RECEIVED', msg);
      io.to(debateId).emit('TURN_CHANGED', { turn: debate.turn });

      if (debate.voiceCount.believer >= VOICE_LIMIT && debate.voiceCount.atheist >= VOICE_LIMIT) {
        await transitionToLive(io, debate);
        return;
      }

      if (debate.isAI && !debate.isAITurn) {
        await handleAIVoiceTurn(io, debate);
      }
    });

    socket.on('VOICE_RECORDING_START', ({ debateId }) => {
      socket.to(debateId).emit('OPPONENT_RECORDING');
    });

    socket.on('VOICE_RECORDING_STOP', ({ debateId }) => {
      socket.to(debateId).emit('OPPONENT_STOPPED');
    });

    socket.on('END_DEBATE', async ({ debateId }) => {
      const debate = store.debates.get(debateId);
      if (!debate) return;
      await finishDebate(io, debate);
    });

    socket.on('disconnect', () => {
      for (const [debateId, debate] of store.debates.entries()) {
        if (debate.phase === 'finished') continue;
        const isBelieverd = debate.believer.socketId === socket.id;
        const isAtheist   = debate.atheist.socketId === socket.id;
        if (isBelieverd || isAtheist) {
          socket.to(debateId).emit('OPPONENT_DISCONNECTED');
        }
      }
    });
  });
}

async function handleAITextTurn(io, debate) {
  debate.isAITurn = true;
  console.log(`[ai-turn] START — side=${debate.aiSide}`);
  io.to(debate.id).emit('AI_TYPING');
  await new Promise(r => setTimeout(r, 700));
  try {
    io.to(debate.id).emit('AI_STREAM_START', { side: debate.aiSide });
    io.to(`spec:${debate.id}`).emit('AI_STREAM_START', { side: debate.aiSide });

    let chunkCount = 0;
    const text = await streamAIResponse(
      { side: debate.aiSide, history: debate.textMessages, phase: 'text', virtualUser: debate.virtualOpponent || null },
      async (chunk) => {
        chunkCount++;
        console.log(`[ai-turn] CHUNK #${chunkCount} callback — emitting to ${debate.id} and spec:${debate.id}`);
        io.to(debate.id).emit('AI_STREAM_CHUNK', { side: debate.aiSide, chunk });
        io.to(`spec:${debate.id}`).emit('AI_STREAM_CHUNK', { side: debate.aiSide, chunk });
        // המודל החדש שולח חלקים קטנים מאוד — השהייה קצרה כדי שהתשובה לא תיכתב לאט מדי
        await new Promise(r => setTimeout(r, 25));
      }
    );
    console.log(`[ai-turn] DONE — ${chunkCount} chunks, ${text.length} total chars`);

    const msg = { side: debate.aiSide, content: text, timestamp: Date.now(), isAI: true };
    debate.textMessages.push(msg);
    debate.textCount[debate.aiSide]++;
    recordMessageTopics(store, text);
    advanceTurn(debate);
    debate.isAITurn = false;

    io.to(debate.id).emit('AI_STREAM_END', { msg });
    io.to(`spec:${debate.id}`).emit('AI_STREAM_END', { msg });
    /** אותה הודעה כמו בהתאמה אנושית — מבטיח שהלקוח לא יפספס עדכון אם מאזין הוסר לרגע (Strict Mode וכו׳) */
    io.to(debate.id).emit('TEXT_MESSAGE_RECEIVED', msg);
    io.to(`spec:${debate.id}`).emit('TEXT_MESSAGE_RECEIVED', msg);
    io.to(debate.id).emit('TURN_CHANGED', { turn: debate.turn });

    // AI debates never transition to voice — infinite text only
  } catch (e) {
    console.error('[ai] text turn error:', e.message);
    debate.isAITurn = false;
    advanceTurn(debate);
    io.to(debate.id).emit('AI_STREAM_ERROR');
    io.to(debate.id).emit('TURN_CHANGED', { turn: debate.turn });
  }
  // המשתמש כתב עוד בזמן שה־AI ענה — עונים גם על זה
  if (debate.aiNeedsReply && debate.phase === 'text') {
    debate.aiNeedsReply = false;
    await handleAITextTurn(io, debate);
  }
}

async function handleAIVoiceTurn(io, debate) {
  debate.isAITurn = true;
  io.to(debate.id).emit('AI_TYPING');
  await new Promise(r => setTimeout(r, 2000));
  try {
    const text = await getAIResponse({
      side: debate.aiSide,
      history: [...debate.textMessages, ...debate.voiceMessages],
      phase: 'voice',
      virtualUser: debate.virtualOpponent || null,
    });
    recordMessageTopics(store, text);
    const msg = { side: debate.aiSide, isAIText: true, content: text, duration: 0, timestamp: Date.now() };
    debate.voiceMessages.push(msg);
    debate.voiceCount[debate.aiSide]++;
    advanceTurn(debate);
    debate.isAITurn = false;

    io.to(debate.id).emit('VOICE_MESSAGE_RECEIVED', msg);
    io.to(debate.id).emit('TURN_CHANGED', { turn: debate.turn });

    if (debate.voiceCount.believer >= VOICE_LIMIT && debate.voiceCount.atheist >= VOICE_LIMIT) {
      await transitionToLive(io, debate);
    }
  } catch (e) {
    console.error('[ai] voice turn error:', e.message);
    debate.isAITurn = false;
    advanceTurn(debate);
    io.to(debate.id).emit('TURN_CHANGED', { turn: debate.turn });
  }
}

async function transitionToVoice(io, debate) {
  debate.phase = 'voice';
  // User goes first in voice phase too
  if (debate.isAI) {
    debate.turn = debate.aiSide === 'believer' ? 'atheist' : 'believer';
  } else {
    debate.turn = 'believer';
  }
  io.to(debate.id).emit('PHASE_CHANGED', { phase: 'voice' });
  io.to(debate.id).emit('TURN_CHANGED', { turn: debate.turn });
  awardPoints(io, debate, 'text');
}

async function transitionToLive(io, debate) {
  debate.phase = 'live';
  io.to(debate.id).emit('PHASE_CHANGED', { phase: 'live' });
  awardPoints(io, debate, 'voice');
}

async function finishDebate(io, debate) {
  if (debate.phase === 'finished') return;
  debate.phase = 'finished';
  debate.finishedAt = Date.now();

  awardPoints(io, debate, 'live');

  let tags = ['דיון'];
  let summary = 'דיון בנושא אמונה ואתאיזם.';
  try {
    const allMessages = [...debate.textMessages];
    if (allMessages.length > 0) {
      const result = await generateDebateSummary(allMessages);
      tags = result.tags || tags;
      summary = result.summary || summary;
    }
  } catch (e) {
    console.error('[ai] summary error:', e.message);
  }

  const archived = {
    id: debate.id,
    believer: debate.believer,
    atheist: debate.atheist,
    isAI: debate.isAI,
    phases: {
      text:  { messages: debate.textMessages },
      voice: { messages: debate.voiceMessages.map(m => ({ ...m, audioB64: undefined, content: m.content })) },
    },
    stats: {
      spectatorPeak: debate.spectatorPeak,
      giftsTotal: debate.giftsReceived.believer + debate.giftsReceived.atheist,
      giftsReceived: debate.giftsReceived,
      duration: Math.round((debate.finishedAt - debate.startedAt) / 1000),
    },
    tags,
    summary,
    archivedAt: new Date().toISOString(),
  };

  store.archivedDebates.unshift(archived);
  if (store.archivedDebates.length > 500) store.archivedDebates.pop();
  saveSnapshot();

  io.to(debate.id).emit('DEBATE_FINISHED', { summary, tags });
}

function awardPoints(io, debate, completedPhase) {
  const pts = { text: 10, voice: 25, live: 50 };
  const delta = pts[completedPhase] || 0;

  for (const side of ['believer', 'atheist']) {
    const info = side === 'believer' ? debate.believer : debate.atheist;
    if (info.socketId === 'ai') continue;

    const user = store.users.get(info.socketId);
    if (!user) continue;

    user.score = (user.score || 0) + delta;
    const voiceDebate = completedPhase === 'voice' || completedPhase === 'live';
    if (voiceDebate) user.voiceDebates = (user.voiceDebates || 0) + 1;

    updateUserScore(store, info.username, delta, {
      voiceDebate,
      side: user.side,
    });

    io.to(info.socketId).emit('SCORE_UPDATED', { newScore: user.score, delta });
  }
}
