// THE DOUGIE CUP — 1v1 Online Multiplayer Relay (Cloudflare Worker + Durable Objects)
// Safe, PG, ephemeral 4-character room codes. No public matchmaking, no free-text chat.

const SAFE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ23456789'; // No vowels, no 0/O/1/I/L
const ALLOWED_REACTIONS = new Set(['🔥', '🎩', '💥', '😱', '👏', 'GG!']);
const ALLOWED_ARENAS = new Set([
  'random', 'volcano', 'glacier', 'lunar', 'thunder', 'shark', 'cyber', 'jurassic', 'coliseum'
]);
const ALLOWED_EMOJIS = new Set([
  '🐉', '❄️', '🚀', '⚡', '🦈', '🐍', '🦖', '👑', '🔥', '🦁', '🐺', '⭐'
]);

// Substring-blocked severe profanity/slurs
const BLOCKED_SUBSTRINGS = [
  'fuck', 'shit', 'bitch', 'asshole', 'bastard', 'cunt', 'dick', 'cock', 'pussy',
  'slut', 'whore', 'fag', 'nigg', 'retard', 'penis', 'vagina', 'porn',
  'boob', 'tits', 'nazi', 'hitler'
];
// Whole-word blocked milder words (avoids false positives like MITCHELL, SHELL, SKILL)
const BLOCKED_WORDS = new Set(['damn', 'crap', 'hell', 'piss', 'kill', 'sex', 'ass']);

function normalizeLeet(s) {
  return s.toLowerCase()
    .replace(/0/g, 'o')
    .replace(/1/g, 'i')
    .replace(/3/g, 'e')
    .replace(/4/g, 'a')
    .replace(/5/g, 's')
    .replace(/7/g, 't')
    .replace(/@/g, 'a')
    .replace(/\$/g, 's');
}

function sanitizePG(str, maxLen, fallback) {
  if (typeof str !== 'string') return fallback;
  const cleaned = str.replace(/[^a-zA-Z0-9 '\-!]/g, '').trim().slice(0, maxLen);
  if (!cleaned) return fallback;
  const leet = normalizeLeet(cleaned);
  const compact = leet.replace(/[^a-z]/g, '');
  for (const w of BLOCKED_SUBSTRINGS) {
    if (compact.includes(w)) return fallback;
  }
  const tokens = leet.split(/[^a-z]+/).filter(Boolean);
  for (const tok of tokens) {
    if (BLOCKED_WORDS.has(tok)) return fallback;
  }
  return cleaned;
}

function sanitizeTeam(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const colorRe = /^#[0-9a-fA-F]{6}$/;
  const roster = Array.isArray(raw.roster) ? raw.roster.slice(0, 3).map((r, idx) => ({
    name: sanitizePG(r && r.name, 12, idx === 0 ? 'PLAYER' : `WING ${idx}`).toUpperCase(),
    num: Math.max(1, Math.min(99, parseInt(r && r.num, 10) || (10 + idx)))
  })) : [{ name: 'PLAYER', num: 10 }, { name: 'TURBO', num: 88 }, { name: 'ROCKY', num: 4 }];
  return {
    id: sanitizePG(String(raw.id || 'custom'), 16, 'custom'),
    name: sanitizePG(raw.name, 18, 'ROCKETS'),
    short: sanitizePG(raw.short, 8, 'ROCKETS').toUpperCase(),
    emoji: ALLOWED_EMOJIS.has(raw.emoji) ? raw.emoji : '🚀',
    primary: colorRe.test(raw.primary) ? raw.primary : '#ef4444',
    secondary: colorRe.test(raw.secondary) ? raw.secondary : '#facc15',
    arenaId: ALLOWED_ARENAS.has(raw.arenaId) && raw.arenaId !== 'random' ? raw.arenaId : 'coliseum',
    spd: Math.max(3, Math.min(5, parseInt(raw.spd, 10) || 4)),
    sht: Math.max(3, Math.min(5, parseInt(raw.sht, 10) || 4)),
    roster
  };
}

function generateRoomCode() {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  let code = '';
  for (let i = 0; i < 4; i++) {
    code += SAFE_ALPHABET[bytes[i] % SAFE_ALPHABET.length];
  }
  return code;
}

function isAllowedOrigin(origin) {
  if (!origin) return false;
  try {
    const u = new URL(origin);
    if (u.protocol === 'https:' && u.hostname === 'reidoutloud.github.io') return true;
    if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) return true;
  } catch (_) {}
  return false;
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': isAllowedOrigin(origin) ? origin : 'https://reidoutloud.github.io',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  };
}

function defaultRoomState() {
  return {
    hostTeam: null,
    guestTeam: null,
    hostVote: 'random',
    guestVote: 'random',
    hostReady: false,
    guestReady: false,
    config: { matchDuration: 120, powerups: true },
    series: { host: 0, guest: 0 },
    inMatch: false,
    lastReaction: { host: 0, guest: 0 }
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (url.pathname === '/health') {
      return new Response(JSON.stringify({ ok: true, service: 'dougie-cup-mp' }), {
        headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) }
      });
    }

    // Create a fresh PG 4-char room code
    if (url.pathname === '/api/rooms' && request.method === 'POST') {
      if (!isAllowedOrigin(origin)) {
        return new Response(JSON.stringify({ error: 'origin_not_allowed' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) }
        });
      }
      const code = generateRoomCode();
      return new Response(JSON.stringify({ code }), {
        headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) }
      });
    }

    // WebSocket room connection: /ws/XXXX?role=host|guest
    const wsMatch = url.pathname.match(/^\/ws\/([BCDFGHJKLMNPQRSTVWXZ2-9]{4})$/i);
    if (wsMatch) {
      if (request.headers.get('Upgrade') !== 'websocket') {
        return new Response('Expected WebSocket', { status: 426 });
      }
      if (!isAllowedOrigin(origin)) {
        return new Response('Forbidden origin', { status: 403 });
      }
      const code = wsMatch[1].toUpperCase();
      const id = env.HOCKEY_ROOM.idFromName(code);
      const stub = env.HOCKEY_ROOM.get(id);
      return stub.fetch(request);
    }

    return new Response('THE DOUGIE CUP Multiplayer Relay', {
      status: 200,
      headers: { 'Content-Type': 'text/plain', ...corsHeaders(origin) }
    });
  }
};

export class HockeyRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.room = defaultRoomState();
    this.state.blockConcurrencyWhile(async () => {
      const saved = await this.state.storage.get('room');
      if (saved && typeof saved === 'object') {
        this.room = { ...defaultRoomState(), ...saved };
      }
    });
  }

  async saveRoom() {
    await this.state.storage.put('room', this.room);
  }

  getSocketByRole(role) {
    for (const ws of this.state.getWebSockets()) {
      const att = ws.deserializeAttachment();
      if (att && att.role === role) return ws;
    }
    return null;
  }

  sendTo(ws, obj) {
    if (!ws) return;
    try { ws.send(JSON.stringify(obj)); } catch (_) {}
  }

  broadcast(obj) {
    const payload = JSON.stringify(obj);
    for (const ws of this.state.getWebSockets()) {
      try { ws.send(payload); } catch (_) {}
    }
  }

  broadcastLobby() {
    this.broadcast({
      t: 'lobby',
      hostConnected: !!this.getSocketByRole('host'),
      guestConnected: !!this.getSocketByRole('guest'),
      hostTeam: this.room.hostTeam,
      guestTeam: this.room.guestTeam,
      hostVote: this.room.hostVote,
      guestVote: this.room.guestVote,
      hostReady: this.room.hostReady,
      guestReady: this.room.guestReady,
      config: this.room.config,
      series: this.room.series,
      inMatch: this.room.inMatch
    });
  }

  async fetch(request) {
    const url = new URL(request.url);
    const reqRole = url.searchParams.get('role') === 'host' ? 'host' : 'guest';

    const existingHost = this.getSocketByRole('host');
    const existingGuest = this.getSocketByRole('guest');

    if (reqRole === 'guest' && !existingHost) {
      return new Response(JSON.stringify({ error: 'room_not_found' }), { status: 404 });
    }
    if (reqRole === 'host' && existingHost) {
      return new Response(JSON.stringify({ error: 'room_in_use' }), { status: 409 });
    }
    if (reqRole === 'guest' && existingGuest) {
      return new Response(JSON.stringify({ error: 'room_full' }), { status: 409 });
    }

    // Fresh room state whenever a new Host opens the room
    if (reqRole === 'host') {
      this.room = defaultRoomState();
      await this.saveRoom();
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.state.acceptWebSocket(server);
    server.serializeAttachment({ role: reqRole });

    this.sendTo(server, { t: 'joined', role: reqRole });
    this.broadcastLobby();

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, rawMessage) {
    if (typeof rawMessage !== 'string' || rawMessage.length > 16384) return;
    let msg;
    try { msg = JSON.parse(rawMessage); } catch { return; }
    if (!msg || typeof msg.t !== 'string') return;

    const att = ws.deserializeAttachment();
    const role = att && att.role;
    if (!role) return;

    // Fast path: live gameplay state (host -> guest) & input (guest -> host)
    if (msg.t === 'st' && role === 'host') {
      const guest = this.getSocketByRole('guest');
      if (guest) {
        try { guest.send(rawMessage); } catch (_) {}
      }
      return;
    }
    if (msg.t === 'in' && role === 'guest') {
      const host = this.getSocketByRole('host');
      if (host) {
        try { host.send(rawMessage); } catch (_) {}
      }
      return;
    }
    if (msg.t === 'ev' && role === 'host') {
      const guest = this.getSocketByRole('guest');
      if (guest) {
        try { guest.send(rawMessage); } catch (_) {}
      }
      return;
    }

    // Lobby & Match Lifecycle (persisted across DO hibernation)
    if (msg.t === 'hello') {
      const clean = sanitizeTeam(msg.team);
      if (role === 'host') this.room.hostTeam = clean;
      else this.room.guestTeam = clean;
      await this.saveRoom();
      this.broadcastLobby();
      return;
    }

    if (msg.t === 'vote_arena') {
      const arena = ALLOWED_ARENAS.has(msg.arenaId) ? msg.arenaId : 'random';
      if (role === 'host') this.room.hostVote = arena;
      else this.room.guestVote = arena;
      await this.saveRoom();
      this.broadcastLobby();
      return;
    }

    if (msg.t === 'host_config' && role === 'host') {
      const dur = msg.matchDuration === 180 ? 180 : 120;
      const pu = msg.powerups !== false;
      this.room.config = { matchDuration: dur, powerups: pu };
      await this.saveRoom();
      this.broadcastLobby();
      return;
    }

    if (msg.t === 'ready') {
      const val = !!msg.ready;
      if (role === 'host') this.room.hostReady = val;
      else this.room.guestReady = val;

      // Auto-start when both players are ready!
      if (this.room.hostReady && this.room.guestReady && this.room.hostTeam && this.room.guestTeam) {
        const arenas = ['volcano', 'glacier', 'lunar', 'thunder', 'shark', 'cyber', 'jurassic', 'coliseum'];
        const pick = (v) => (v === 'random' ? arenas[Math.floor(Math.random() * arenas.length)] : v);
        const a1 = this.room.hostVote;
        const a2 = this.room.guestVote;
        let chosen;
        if (a1 === 'random' && a2 === 'random') chosen = pick('random');
        else if (a1 === 'random') chosen = a2;
        else if (a2 === 'random') chosen = a1;
        else chosen = Math.random() < 0.5 ? a1 : a2;

        this.room.inMatch = true;
        this.room.hostReady = false;
        this.room.guestReady = false;
        await this.saveRoom();
        this.broadcastLobby();
        this.broadcast({
          t: 'start_match',
          arenaId: chosen,
          config: this.room.config,
          hostTeam: this.room.hostTeam,
          guestTeam: this.room.guestTeam,
          series: this.room.series
        });
      } else {
        await this.saveRoom();
        this.broadcastLobby();
      }
      return;
    }

    if (msg.t === 'match_end' && role === 'host') {
      this.room.inMatch = false;
      if (msg.winner === 'host') this.room.series.host++;
      else if (msg.winner === 'guest') this.room.series.guest++;
      await this.saveRoom();
      this.broadcast({
        t: 'match_end',
        winner: msg.winner,
        scoreHome: msg.scoreHome,
        scoreAway: msg.scoreAway,
        isOT: !!msg.isOT,
        stats: msg.stats || {},
        statsAway: msg.statsAway || {},
        series: this.room.series
      });
      this.broadcastLobby();
      return;
    }

    if (msg.t === 'react') {
      const now = Date.now();
      if (!ALLOWED_REACTIONS.has(msg.emoji)) return;
      if (now - (this.room.lastReaction[role] || 0) < 1600) return;
      this.room.lastReaction[role] = now;
      this.broadcast({ t: 'react', from: role, emoji: msg.emoji });
      return;
    }

    if (msg.t === 'ping') {
      this.sendTo(ws, { t: 'pong', ts: msg.ts });
    }
  }

  async webSocketClose(ws) {
    const att = ws.deserializeAttachment();
    const role = att && att.role;
    this.room.inMatch = false;
    if (role === 'host') {
      this.room = defaultRoomState();
      await this.state.storage.delete('room');
      this.broadcast({ t: 'peer_left', role: 'host' });
    } else if (role === 'guest') {
      this.room.guestTeam = null;
      this.room.guestReady = false;
      this.room.guestVote = 'random';
      await this.saveRoom();
      this.broadcast({ t: 'peer_left', role: 'guest' });
      this.broadcastLobby();
    }
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }
}
