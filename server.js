const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' }, pingInterval: 10000, pingTimeout: 25000 });

app.use(express.static(path.join(__dirname, 'public')));

const SUITS = ['spades', 'hearts', 'diamonds', 'clubs'];
const SUIT_SYMBOL = { spades: '♠', hearts: '♥', diamonds: '♦', clubs: '♣' };
const RANKS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];
const RANK_LABEL = { 2: '2', 3: '3', 4: '4', 5: '5', 6: '6', 7: '7', 8: '8', 9: '9', 10: '10', 11: 'J', 12: 'Q', 13: 'K', 14: 'A' };
const BLIND_SCHEDULE = [[10, 20], [20, 40], [30, 60], [50, 100], [100, 200], [150, 300], [200, 400], [300, 600], [500, 1000]];

const rooms = new Map();

function makeRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 5; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return rooms.has(code) ? makeRoomCode() : code;
}

function createDeck() {
  const deck = [];
  for (const suit of SUITS) {
    for (const rank of RANKS) deck.push({ rank, suit, id: `${rank}-${suit}` });
  }
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function evaluate5(cards) {
  const ranks = cards.map(c => c.rank).sort((a, b) => b - a);
  const isFlush = cards.every(c => c.suit === cards[0].suit);
  let isStraight = false;
  let straightHigh = 0;
  const unique = [...new Set(ranks)];
  if (unique.length === 5) {
    if (unique[0] - unique[4] === 4) { isStraight = true; straightHigh = unique[0]; }
    else if (unique[0] === 14 && unique[1] === 5 && unique[2] === 4 && unique[3] === 3 && unique[4] === 2) { isStraight = true; straightHigh = 5; }
  }
  const counts = {};
  for (const r of ranks) counts[r] = (counts[r] || 0) + 1;
  const groups = Object.entries(counts).map(([r, c]) => ({ rank: Number(r), count: c })).sort((a, b) => (b.count - a.count) || (b.rank - a.rank));
  if (isStraight && isFlush) return { score: [8, straightHigh], name: straightHigh === 14 ? '로열 플러시' : '스트레이트 플러시', cards };
  if (groups[0].count === 4) return { score: [7, groups[0].rank, groups[1].rank], name: '포카드', cards };
  if (groups[0].count === 3 && groups[1].count === 2) return { score: [6, groups[0].rank, groups[1].rank], name: '풀하우스', cards };
  if (isFlush) return { score: [5, ...ranks], name: '플러시', cards };
  if (isStraight) return { score: [4, straightHigh], name: '스트레이트', cards };
  if (groups[0].count === 3) return { score: [3, groups[0].rank, ...groups.slice(1).map(g => g.rank)], name: '트리플', cards };
  if (groups[0].count === 2 && groups[1].count === 2) return { score: [2, groups[0].rank, groups[1].rank, groups[2].rank], name: '투페어', cards };
  if (groups[0].count === 2) return { score: [1, groups[0].rank, ...groups.slice(1).map(g => g.rank)], name: `원페어 (${RANK_LABEL[groups[0].rank]})`, cards };
  return { score: [0, ...ranks], name: `하이카드 (${RANK_LABEL[ranks[0]]})`, cards };
}

function compareScores(a, b) {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) - (b[i] || 0);
  }
  return 0;
}

function evaluateBestHand(allCards) {
  if (allCards.length < 5) {
    if (allCards.length === 2 && allCards[0].rank === allCards[1].rank) {
      return { score: [1, allCards[0].rank], name: `포켓 페어 (${RANK_LABEL[allCards[0].rank]})`, cards: allCards };
    }
    const hi = Math.max(...allCards.map(c => c.rank));
    return { score: [0, hi], name: `하이카드 (${RANK_LABEL[hi]})`, cards: allCards };
  }
  let best = null;
  const n = allCards.length;
  for (let i = 0; i < n - 4; i++)
    for (let j = i + 1; j < n - 3; j++)
      for (let k = j + 1; k < n - 2; k++)
        for (let l = k + 1; l < n - 1; l++)
          for (let m = l + 1; m < n; m++) {
            const res = evaluate5([allCards[i], allCards[j], allCards[k], allCards[l], allCards[m]]);
            if (!best || compareScores(res.score, best.score) > 0) best = res;
          }
  return best;
}

function addLog(room, text) {
  room.logs.unshift(text);
  if (room.logs.length > 35) room.logs.pop();
}

const DEFAULT_AVATARS = ['😎', '🦊', '🦉', '🦁', '🐼', '🐱', '🐶', '🤖'];
function createRoom(hostSocket, { name, avatar, maxPlayers, sb, bb, intervalMin, timeChips }) {
  const code = makeRoomCode();
  const safeMax = Math.max(2, Math.min(4, Number(maxPlayers) || 3));
  const safeSb = Math.max(1, Math.floor(Number(sb) || 10));
  const safeBb = Math.max(safeSb + 1, Math.floor(Number(bb) || safeSb * 2));
  const safeInt = Math.max(0, Math.min(120, Math.floor(Number(intervalMin) ?? 10)));
  const safeTc = Math.max(1, Math.min(10, Math.floor(Number(timeChips) || 3)));

  const room = {
    code,
    maxPlayers: safeMax,
    hostSocketId: hostSocket.id,
    started: false,
    handNumber: 0,
    dealerIdx: 0,
    blindLevel: 0,
    sb: safeSb,
    bb: safeBb,
    blindIntervalMin: safeInt,
    blindSecondsLeft: safeInt * 60,
    pendingBlindLevelUp: false,
    customBlindPending: null,
    blindTimer: null,
    turnSecondsLeft: 30,
    turnTimer: null,
    autoNextTimer: null,
    autoNextSeconds: 0,
    autoNextPaused: false,
    deck: [],
    community: [],
    street: 'LOBBY',
    pot: 0,
    currentBet: 0,
    minRaise: safeBb,
    turnIdx: 0,
    handOver: false,
    gameOver: false,
    revealAll: false,
    winningCardIds: [],
    winnerSeats: [],
    winSummarySub: '',
    message: `친구들이 입장하기를 기다리는 중입니다 (최대 ${safeMax}명).`,
    logs: [],
    players: [{
      socketId: hostSocket.id,
      seat: 0,
      name: (name || '').trim() || '플레이어 1',
      avatar: avatar || DEFAULT_AVATARS[0],
      chips: 2000,
      timeChips: safeTc,
      cards: [],
      bet: 0,
      totalBet: 0,
      folded: false,
      allIn: false,
      busted: false,
      acted: false,
      lastAction: ''
    }],
    startingTimeChips: safeTc
  };
  rooms.set(code, room);
  hostSocket.join(code);
  return room;
}

function broadcastRoom(room) {
  for (const p of room.players) {
    if (!p.socketId || p.left) continue;
    const view = {
      code: room.code,
      maxPlayers: room.maxPlayers,
      isHost: p.socketId === room.hostSocketId,
      started: room.started,
      handNumber: room.handNumber,
      dealerIdx: room.dealerIdx,
      blindLevel: room.blindLevel,
      sb: room.sb,
      bb: room.bb,
      blindIntervalMin: room.blindIntervalMin,
      blindSecondsLeft: room.blindSecondsLeft,
      turnSecondsLeft: room.turnSecondsLeft,
      autoNextSeconds: room.autoNextSeconds,
      autoNextPaused: room.autoNextPaused,
      community: room.community,
      street: room.street,
      pot: room.pot,
      currentBet: room.currentBet,
      minRaise: room.minRaise,
      turnIdx: room.turnIdx,
      handOver: room.handOver,
      gameOver: room.gameOver,
      revealAll: room.revealAll,
      winningCardIds: room.winningCardIds,
      winnerSeats: room.winnerSeats,
      winSummarySub: room.winSummarySub,
      message: room.message,
      logs: room.logs,
      mySeat: p.seat,
      players: room.players.map(pl => ({
        seat: pl.seat,
        name: pl.name,
        avatar: pl.avatar || DEFAULT_AVATARS[pl.seat % DEFAULT_AVATARS.length],
        chips: pl.chips,
        timeChips: pl.timeChips,
        bet: pl.bet,
        folded: pl.folded,
        allIn: pl.allIn,
        busted: pl.busted,
        lastAction: pl.lastAction,
        lastActionType: pl.lastActionType || '',
        cardCount: pl.cards.length,
        shownCards: pl.shownCards || [false, false],
        cards: (pl.seat === p.seat || (room.revealAll && !pl.folded && !pl.busted))
          ? pl.cards
          : pl.cards.map((c, ci) => (pl.shownCards && pl.shownCards[ci]) ? c : null)
      }))
    };
    io.to(p.socketId).emit('state', view);
  }
}

function nextSeat(room, fromIdx, pred) {
  const n = room.players.length;
  for (let s = 1; s <= n; s++) {
    const idx = (fromIdx + s) % n;
    if (pred(room.players[idx])) return idx;
  }
  return -1;
}

function stopTurnTimer(room) {
  if (room.turnTimer) { clearInterval(room.turnTimer); room.turnTimer = null; }
}

function startTurnTimer(room) {
  stopTurnTimer(room);
  if (!room.started || room.handOver || room.gameOver) return;
  room.turnSecondsLeft = 30;
  io.to(room.code).emit('turnTimer', { turnSecondsLeft: room.turnSecondsLeft });
  room.turnTimer = setInterval(() => {
    if (!room.started || room.handOver || room.gameOver) { stopTurnTimer(room); return; }
    room.turnSecondsLeft--;
    io.to(room.code).emit('turnTimer', { turnSecondsLeft: room.turnSecondsLeft });
    if (room.turnSecondsLeft <= 0) {
      stopTurnTimer(room);
      const p = room.players[room.turnIdx];
      if (!p) return;
      const toCall = Math.max(0, room.currentBet - p.bet);
      const act = toCall === 0 ? 'check' : 'fold';
      addLog(room, `⌛ ${p.name} 시간 초과 (자동 ${act === 'check' ? '체크' : '폴드'})`);
      handlePlayerAction(room, p, act, 0);
    }
  }, 1000);
}

function startBlindTimer(room) {
  if (room.blindTimer) { clearInterval(room.blindTimer); room.blindTimer = null; }
  if (room.blindIntervalMin <= 0) {
    room.blindSecondsLeft = 0;
    io.to(room.code).emit('timer', { blindSecondsLeft: 0, blindLevel: room.blindLevel, blindIntervalMin: 0 });
    return;
  }
  room.blindSecondsLeft = room.blindIntervalMin * 60;
  io.to(room.code).emit('timer', { blindSecondsLeft: room.blindSecondsLeft, blindLevel: room.blindLevel, blindIntervalMin: room.blindIntervalMin });
  room.blindTimer = setInterval(() => {
    if (room.gameOver || !room.started || room.blindIntervalMin <= 0) return;
    room.blindSecondsLeft--;
    if (room.blindSecondsLeft <= 0) {
      if (room.blindLevel < BLIND_SCHEDULE.length - 1) {
        room.blindLevel++;
        room.pendingBlindLevelUp = true;
        const [nsb, nbb] = BLIND_SCHEDULE[room.blindLevel];
        addLog(room, `⏱️ 시간 경과! 다음 핸드부터 블라인드 ${nsb}/${nbb}`);
      }
      room.blindSecondsLeft = room.blindIntervalMin * 60;
    }
    io.to(room.code).emit('timer', { blindSecondsLeft: room.blindSecondsLeft, blindLevel: room.blindLevel, blindIntervalMin: room.blindIntervalMin });
  }, 1000);
}

function postBlind(room, p, amount, label) {
  const paid = Math.min(p.chips, amount);
  p.chips -= paid;
  p.bet += paid;
  p.totalBet += paid;
  room.pot += paid;
  if (p.chips === 0) p.allIn = true;
  p.lastAction = `${label} ${paid}`;
  addLog(room, `${p.name}: ${label} ${paid}`);
}

function clearAutoNext(room) {
  if (room.autoNextTimer) { clearInterval(room.autoNextTimer); room.autoNextTimer = null; }
  room.autoNextSeconds = 0;
  room.autoNextPaused = false;
}

function scheduleAutoNextHand(room) {
  clearAutoNext(room);
  const alive = room.players.filter(p => !p.busted);
  if (alive.length <= 1) {
    room.gameOver = true;
    if (room.blindTimer) clearInterval(room.blindTimer);
    stopTurnTimer(room);
    const champ = alive[0];
    room.message = champ ? `🏆 ${champ.name}님이 최종 우승했습니다! (${champ.chips.toLocaleString()} 칩)` : '게임 종료';
    broadcastRoom(room);
    return;
  }
  room.autoNextSeconds = 7;
  room.autoNextPaused = false;
  broadcastRoom(room);
  room.autoNextTimer = setInterval(() => {
    if (!room.handOver || room.gameOver) { clearAutoNext(room); return; }
    if (room.autoNextPaused) return;
    room.autoNextSeconds--;
    if (room.autoNextSeconds <= 0) {
      clearAutoNext(room);
      startNextHand(room);
    } else {
      io.to(room.code).emit('autoNext', { autoNextSeconds: room.autoNextSeconds });
    }
  }, 1000);
}

function startNextHand(room) {
  clearAutoNext(room);
  stopTurnTimer(room);
  const alive = room.players.filter(p => !p.busted);
  if (alive.length <= 1) {
    room.gameOver = true;
    if (room.blindTimer) clearInterval(room.blindTimer);
    const champ = alive[0];
    room.message = champ ? `🏆 ${champ.name}님이 최종 우승했습니다! (${champ.chips.toLocaleString()} 칩)` : '게임 종료';
    broadcastRoom(room);
    return;
  }

  if (room.customBlindPending) {
    room.sb = room.customBlindPending.sb;
    room.bb = room.customBlindPending.bb;
    room.customBlindPending = null;
  } else if (room.pendingBlindLevelUp) {
    const [nsb, nbb] = BLIND_SCHEDULE[room.blindLevel];
    room.sb = nsb;
    room.bb = nbb;
    room.pendingBlindLevelUp = false;
  }

  room.handNumber++;
  if (room.handNumber > 1) room.dealerIdx = nextSeat(room, room.dealerIdx, p => !p.busted);
  room.deck = createDeck();
  room.community = [];
  room.street = 'PREFLOP';
  room.pot = 0;
  room.currentBet = room.bb;
  room.minRaise = room.bb;
  room.handOver = false;
  room.revealAll = false;
  room.winningCardIds = [];
  room.winnerSeats = [];
  room.winSummarySub = '';

  for (const p of room.players) {
    p.cards = [];
    p.shownCards = [false, false];
    p.bet = 0;
    p.totalBet = 0;
    p.folded = p.busted;
    p.allIn = false;
    p.acted = false;
    p.lastAction = p.busted ? '탈락' : '';
    p.lastActionType = '';
  }

  for (const p of alive) p.cards = [room.deck.pop(), room.deck.pop()];

  let sbIdx, bbIdx, firstIdx;
  if (alive.length === 2) {
    sbIdx = room.dealerIdx;
    bbIdx = nextSeat(room, sbIdx, p => !p.busted);
    firstIdx = sbIdx;
  } else {
    sbIdx = nextSeat(room, room.dealerIdx, p => !p.busted);
    bbIdx = nextSeat(room, sbIdx, p => !p.busted);
    firstIdx = nextSeat(room, bbIdx, p => !p.busted);
  }

  io.to(room.code).emit('shuffle');
  addLog(room, `--- 핸드 #${room.handNumber} (블라인드 ${room.sb}/${room.bb}, 딜러: ${room.players[room.dealerIdx].name}) ---`);
  postBlind(room, room.players[sbIdx], room.sb, 'SB');
  postBlind(room, room.players[bbIdx], room.bb, 'BB');
  room.currentBet = Math.max(room.players[sbIdx].bet, room.players[bbIdx].bet, room.bb);
  room.turnIdx = firstIdx;
  room.message = `${room.players[room.turnIdx].name}님의 차례입니다.`;
  broadcastRoom(room);
  startTurnTimer(room);
}

function proceedStreet(room) {
  stopTurnTimer(room);
  for (const p of room.players) {
    p.bet = 0;
    p.acted = false;
    if (!p.folded && !p.busted && !p.allIn) { p.lastAction = ''; p.lastActionType = ''; }
  }
  room.currentBet = 0;
  room.minRaise = room.bb;

  if (room.street === 'PREFLOP') {
    room.street = 'FLOP';
    room.community.push(room.deck.pop(), room.deck.pop(), room.deck.pop());
  } else if (room.street === 'FLOP') {
    room.street = 'TURN';
    room.community.push(room.deck.pop());
  } else if (room.street === 'TURN') {
    room.street = 'RIVER';
    room.community.push(room.deck.pop());
  } else if (room.street === 'RIVER') {
    resolveShowdown(room);
    return;
  }

  const canAct = room.players.filter(p => !p.busted && !p.folded && !p.allIn);
  if (canAct.length < 2) {
    room.revealAll = true;
    const isBeforeRiver = room.street === 'TURN';
    const isAtRiver = room.street === 'RIVER';
    room.message = isBeforeRiver
      ? '🔥 올인 쇼다운! 운명의 리버 카드를 천천히 공개합니다...'
      : (isAtRiver ? '리버 공개! 최종 승부를 판정합니다...' : '올인 상황! 남은 카드를 공개합니다...');
    broadcastRoom(room);
    const delayMs = isBeforeRiver ? 2300 : (isAtRiver ? 1300 : 900);
    setTimeout(() => proceedStreet(room), delayMs);
    return;
  }

  room.turnIdx = nextSeat(room, room.dealerIdx, p => !p.busted && !p.folded && !p.allIn);
  room.message = `${room.players[room.turnIdx].name}님의 차례입니다.`;
  broadcastRoom(room);
  startTurnTimer(room);
}

function resolveShowdown(room) {
  stopTurnTimer(room);
  room.street = 'SHOWDOWN';
  room.handOver = true;
  room.revealAll = true;
  const active = room.players.filter(p => !p.busted && !p.folded);
  const evalMap = {};
  for (const p of active) evalMap[p.seat] = evaluateBestHand([...p.cards, ...room.community]);

  const contributors = room.players.filter(p => p.totalBet > 0);
  const levels = [...new Set(contributors.map(p => p.totalBet))].sort((a, b) => a - b);
  const pots = [];
  let prev = 0;
  for (const lvl of levels) {
    const slice = lvl - prev;
    let amt = 0;
    const eligible = [];
    for (const p of contributors) {
      if (p.totalBet >= lvl) {
        amt += slice;
        if (!p.folded && !p.busted) eligible.push(p.seat);
      }
    }
    if (amt > 0 && eligible.length > 0) pots.push({ amt, eligible });
    else if (amt > 0 && pots.length > 0) pots[pots.length - 1].amt += amt;
    prev = lvl;
  }

  const wins = {};
  pots.forEach((pot, idx) => {
    let bestScore = null;
    let winners = [];
    for (const sid of pot.eligible) {
      const r = evalMap[sid];
      if (!bestScore || compareScores(r.score, bestScore) > 0) { bestScore = r.score; winners = [sid]; }
      else if (compareScores(r.score, bestScore) === 0) winners.push(sid);
    }
    const share = Math.floor(pot.amt / winners.length);
    let rem = pot.amt - share * winners.length;
    for (const wid of winners) {
      const bonus = rem > 0 ? 1 : 0;
      if (rem > 0) rem--;
      wins[wid] = (wins[wid] || 0) + share + bonus;
      room.players[wid].chips += share + bonus;
      if (idx === 0) room.winningCardIds.push(...evalMap[wid].cards.map(c => c.id));
    }
  });

  room.winnerSeats = active.filter(p => wins[p.seat] > 0).map(p => p.seat);
  room.winSummarySub = active.filter(p => wins[p.seat] > 0).map(p => `${evalMap[p.seat].name} (+${wins[p.seat]})`).join(' / ');
  const parts = active.filter(p => wins[p.seat] > 0).map(p => `${p.name} (${evalMap[p.seat].name}, +${wins[p.seat]})`);
  room.message = `쇼다운 우승: ${parts.join(' / ')}`;
  addLog(room, `🏆 ${room.message}`);
  for (const p of room.players) if (p.chips <= 0) p.busted = true;
  scheduleAutoNextHand(room);
}

function handlePlayerAction(room, p, type, amount) {
  const toCall = Math.max(0, room.currentBet - p.bet);
  if (type === 'fold') {
    p.folded = true; p.acted = true; p.lastAction = '폴드'; p.lastActionType = 'fold';
    addLog(room, `${p.name}: 폴드`);
    io.to(room.code).emit('callout', { name: p.name, label: 'FOLD', style: 'fold' });
  } else if (type === 'check' && toCall === 0) {
    p.acted = true; p.lastAction = '체크'; p.lastActionType = 'check';
    addLog(room, `${p.name}: 체크`);
    io.to(room.code).emit('callout', { name: p.name, label: 'CHECK ✓', style: 'check' });
  } else if (type === 'call') {
    const paid = Math.min(p.chips, toCall);
    p.chips -= paid; p.bet += paid; p.totalBet += paid; room.pot += paid; p.acted = true;
    if (p.chips === 0) p.allIn = true;
    p.lastAction = p.allIn ? `올인 ${p.bet}` : `콜 ${paid}`;
    p.lastActionType = p.allIn ? 'allin' : 'call';
    addLog(room, `${p.name}: ${p.lastAction}`);
    io.to(room.code).emit('callout', { name: p.name, label: p.allIn ? `ALL-IN ${p.bet}!` : `CALL ${paid}`, style: p.allIn ? 'allin' : 'call' });
  } else if (type === 'raise') {
    const maxBet = p.bet + p.chips;
    const twoXMin = room.currentBet === 0 ? room.bb : room.currentBet * 2;
    const reqAmt = Number(amount) || 0;
    const target = reqAmt >= maxBet ? maxBet : Math.min(maxBet, Math.max(reqAmt, twoXMin));
    const added = target - p.bet;
    const diff = target - room.currentBet;
    p.chips -= added; p.bet = target; p.totalBet += added; room.pot += added; p.acted = true;
    if (target > room.currentBet) {
      if (diff >= room.minRaise) room.minRaise = diff;
      room.currentBet = target;
      for (const o of room.players) if (o.seat !== p.seat && !o.folded && !o.busted && !o.allIn) o.acted = false;
    }
    if (p.chips === 0) p.allIn = true;
    const wasZero = room.currentBet === target && diff === 0 ? false : (target - diff === 0);
    p.lastAction = p.allIn ? `올인 ${target}` : (wasZero ? `베팅 ${target}` : `레이즈 ${target}`);
    p.lastActionType = p.allIn ? 'allin' : (wasZero ? 'bet' : 'raise');
    addLog(room, `${p.name}: ${p.lastAction}`);
    io.to(room.code).emit('callout', { name: p.name, label: p.allIn ? `ALL-IN ${target}!` : `${wasZero ? 'BET' : 'RAISE'} ${target}`, style: p.lastActionType });
  } else {
    return;
  }

  const rem = room.players.filter(pl => !pl.busted && !pl.folded);
  if (rem.length === 1) {
    stopTurnTimer(room);
    room.handOver = true;
    rem[0].chips += room.pot;
    room.winnerSeats = [rem[0].seat];
    room.winSummarySub = `+${room.pot.toLocaleString()} 칩 · 상대 폴드`;
    room.message = `${rem[0].name}님이 팟 ${room.pot} 칩을 획득했습니다!`;
    addLog(room, `🏆 ${room.message}`);
    for (const pl of room.players) if (pl.chips <= 0) pl.busted = true;
    scheduleAutoNextHand(room);
    return;
  }

  const canAct = room.players.filter(pl => !pl.busted && !pl.folded && !pl.allIn);
  if (canAct.length === 0 || canAct.every(pl => pl.acted && pl.bet === room.currentBet)) {
    proceedStreet(room);
  } else {
    room.turnIdx = nextSeat(room, room.turnIdx, pl => !pl.busted && !pl.folded && !pl.allIn);
    room.message = `${room.players[room.turnIdx].name}님의 차례입니다.`;
    broadcastRoom(room);
    startTurnTimer(room);
  }
}

io.on('connection', (socket) => {
  socket.on('createRoom', (opts) => {
    const room = createRoom(socket, opts || {});
    broadcastRoom(room);
  });

  socket.on('changeAvatar', ({ code, avatar }) => {
    const room = rooms.get(code);
    if (!room || !avatar) return;
    const p = room.players.find(pl => pl.socketId === socket.id);
    if (!p) return;
    p.avatar = String(avatar).slice(0, 4);
    broadcastRoom(room);
  });

  socket.on('rejoinRoom', ({ code, name }) => {
    const room = rooms.get((code || '').trim().toUpperCase());
    if (!room) return;
    const target = room.players.find(pl => pl.name === (name || '').trim());
    if (!target) return;
    const wasHost = room.hostSocketId === target.socketId;
    target.socketId = socket.id;
    if (wasHost) room.hostSocketId = socket.id;
    socket.join(room.code);
    broadcastRoom(room);
  });

  socket.on('joinRoom', ({ code, name, avatar }) => {
    const room = rooms.get((code || '').trim().toUpperCase());
    if (!room) return socket.emit('errorMsg', '존재하지 않는 방 코드입니다.');
    if (room.started) return socket.emit('errorMsg', '이미 게임이 시작된 방입니다.');
    if (room.players.length >= room.maxPlayers) return socket.emit('errorMsg', `방이 가득 찼습니다 (최대 ${room.maxPlayers}명).`);
    room.players.push({
      socketId: socket.id,
      seat: room.players.length,
      name: (name || '').trim() || `플레이어 ${room.players.length + 1}`,
      avatar: avatar || DEFAULT_AVATARS[room.players.length % DEFAULT_AVATARS.length],
      chips: 2000,
      timeChips: room.startingTimeChips,
      cards: [],
      bet: 0,
      totalBet: 0,
      folded: false,
      allIn: false,
      busted: false,
      acted: false,
      lastAction: ''
    });
    socket.join(room.code);
    addLog(room, `${room.players[room.players.length - 1].name}님이 입장했습니다.`);
    broadcastRoom(room);
  });

  socket.on('startGame', ({ code }) => {
    const room = rooms.get(code);
    if (!room || room.started || room.players.length < 2) return;
    room.started = true;
    startBlindTimer(room);
    startNextHand(room);
  });

  socket.on('useTimeChip', ({ code }) => {
    const room = rooms.get(code);
    if (!room || !room.started || room.handOver || room.gameOver) return;
    const p = room.players[room.turnIdx];
    if (!p || p.socketId !== socket.id || p.timeChips <= 0) return;
    p.timeChips -= 1;
    room.turnSecondsLeft += 30;
    addLog(room, `⏱️ ${p.name}: 타임칩 사용 (+30초, 남은 ${p.timeChips}개)`);
    broadcastRoom(room);
  });

  socket.on('updateBlinds', ({ code, sb, bb, intervalMin, immediate }) => {
    const room = rooms.get(code);
    if (!room) return;
    const nsb = Math.max(1, Math.floor(Number(sb) || room.sb));
    const nbb = Math.max(nsb + 1, Math.floor(Number(bb) || nsb * 2));
    const nint = Math.max(0, Math.min(120, Math.floor(Number(intervalMin) ?? room.blindIntervalMin)));
    if (nint !== room.blindIntervalMin) {
      room.blindIntervalMin = nint;
      if (room.started) startBlindTimer(room);
    }
    if (immediate) {
      room.sb = nsb;
      room.bb = nbb;
      room.minRaise = Math.max(room.minRaise, nbb);
      room.customBlindPending = null;
      addLog(room, `⚙️ 블라인드 즉시 변경: ${nsb}/${nbb}`);
    } else {
      room.customBlindPending = { sb: nsb, bb: nbb };
      addLog(room, `⚙️ 다음 핸드부터 블라인드 ${nsb}/${nbb} 적용`);
    }
    broadcastRoom(room);
  });

  socket.on('action', ({ code, type, amount }) => {
    const room = rooms.get(code);
    if (!room || !room.started || room.handOver || room.gameOver) return;
    const p = room.players[room.turnIdx];
    if (!p || p.socketId !== socket.id) return;
    handlePlayerAction(room, p, type, amount);
  });

  socket.on('toggleShowCard', ({ code, cardIdx }) => {
    const room = rooms.get(code);
    if (!room || !room.started || room.gameOver) return;
    const idx = Number(cardIdx);
    if (idx !== 0 && idx !== 1) return;
    const p = room.players.find(pl => pl.socketId === socket.id);
    if (!p || p.busted || p.cards.length < 2) return;
    if (!p.folded && !room.handOver) return;
    if (!Array.isArray(p.shownCards) || p.shownCards.length !== 2) p.shownCards = [false, false];
    p.shownCards[idx] = !p.shownCards[idx];
    if (p.shownCards[idx]) {
      addLog(room, `👀 ${p.name}님이 카드를 공개했습니다.`);
      io.to(room.code).emit('callout', { name: p.name, label: '👀 SHOW!', style: 'check' });
    }
    broadcastRoom(room);
  });

  socket.on('leaveRoom', ({ code }) => {
    const room = rooms.get((code || '').trim().toUpperCase());
    if (!room) return;
    const idx = room.players.findIndex(pl => pl.socketId === socket.id);
    if (idx === -1) return;
    const leaving = room.players[idx];
    socket.leave(room.code);

    if (!room.started) {
      room.players.splice(idx, 1);
      if (room.players.length === 0) {
        if (room.blindTimer) clearInterval(room.blindTimer);
        stopTurnTimer(room);
        rooms.delete(room.code);
        return;
      }
      room.players.forEach((pl, i) => { pl.seat = i; });
      if (room.hostSocketId === socket.id) room.hostSocketId = room.players[0].socketId;
      addLog(room, `🚪 ${leaving.name}님이 방을 나갔습니다.`);
      broadcastRoom(room);
      return;
    }

    leaving.left = true;
    leaving.socketId = null;
    leaving.folded = true;
    leaving.busted = true;
    leaving.acted = true;
    leaving.lastAction = '퇴장';
    leaving.lastActionType = 'fold';
    addLog(room, `🚪 ${leaving.name}님이 방을 나갔습니다.`);

    const activePlayers = room.players.filter(pl => pl.socketId && !pl.left);
    if (activePlayers.length === 0) {
      if (room.blindTimer) clearInterval(room.blindTimer);
      stopTurnTimer(room);
      if (room.autoNextTimer) { clearInterval(room.autoNextTimer); room.autoNextTimer = null; }
      rooms.delete(room.code);
      return;
    }
    if (room.hostSocketId === socket.id) {
      room.hostSocketId = activePlayers[0].socketId;
    }

    const rem = room.players.filter(pl => !pl.busted && !pl.folded);
    if (rem.length === 1 && !room.handOver) {
      stopTurnTimer(room);
      room.handOver = true;
      rem[0].chips += room.pot;
      room.winnerSeats = [rem[0].seat];
      room.winSummarySub = `+${room.pot.toLocaleString()} 칩 · 상대 퇴장`;
      room.message = `${rem[0].name}님이 팟 ${room.pot} 칩을 획득했습니다! (상대 퇴장)`;
      scheduleAutoNextHand(room);
      return;
    }

    if (!room.handOver && room.turnIdx === leaving.seat) {
      const canAct = room.players.filter(pl => !pl.busted && !pl.folded && !pl.allIn);
      if (canAct.length === 0 || canAct.every(pl => pl.acted && pl.bet === room.currentBet)) {
        proceedStreet(room);
      } else {
        room.turnIdx = nextSeat(room, room.turnIdx, pl => !pl.busted && !pl.folded && !pl.allIn);
        room.message = `${room.players[room.turnIdx].name}님의 차례입니다.`;
        broadcastRoom(room);
        startTurnTimer(room);
      }
      return;
    }
    broadcastRoom(room);
  });

  socket.on('toggleAutoNextPause', ({ code }) => {
    const room = rooms.get(code);
    if (!room || !room.handOver || room.gameOver) return;
    room.autoNextPaused = !room.autoNextPaused;
    broadcastRoom(room);
  });

  socket.on('nextHand', ({ code }) => {
    const room = rooms.get(code);
    if (!room || !room.handOver || room.gameOver) return;
    startNextHand(room);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`홀덤 온라인 서버 실행 중: http://localhost:${PORT}`));
