// ============================================================================
// Part 12: Multiplayer — BroadcastChannel (same browser), WebRTC P2P,
// WebSocket relay (internet code-join via our own relay server).
// ============================================================================
// Internet relay endpoint (our own Render Web Service; override via
// localStorage 'wc_signal_url' for self-hosting/testing). Empty string
// disables the internet path entirely.
const SIGNAL_URL = (function () {
  try { return localStorage.getItem('wc_signal_url') || 'wss://webcraft-qkwp.onrender.com'; } catch (e) { return ''; }
})();
const Chat = {
  history: [],
  add(text, color) {
    const hist = $('chat-history');
    const el = mkEl('div', 'chat-msg', hist);
    if (color) el.style.color = color;
    // basic MC color code support: §a green etc.
    el.innerHTML = '';
    let buf = '', curColor = color || '';
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '§' && i + 1 < text.length) {
        if (buf) { const s = mkEl('span', '', el, buf); if (curColor) s.style.color = curColor; buf = ''; }
        const code = text[++i];
        const map = { a: '#55FF55', b: '#55FFFF', c: '#FF5555', d: '#FF55FF', e: '#FFFF55', f: '#FFFFFF', 7: '#AAAAAA', 8: '#555555', 6: '#FFAA00', '9': '#5555FF', '1': '#0000AA' };
        curColor = map[code] || curColor;
      } else buf += text[i];
    }
    if (buf) { const s = mkEl('span', '', el, buf); if (curColor) s.style.color = curColor; }
    this.history.push(text);
    if (this.history.length > 100) this.history.shift();
    while (hist.children.length > 14) hist.removeChild(hist.firstChild);
    hist.scrollTop = hist.scrollHeight;
    // reveal chat briefly
    $('chat-container').classList.remove('hidden-chat');
    clearTimeout(this._hideT);
    this._hideT = setTimeout(() => { if (!$('chat-input-wrap').style.display.includes('flex')) $('chat-container').classList.add('hidden-chat'); }, 8000);
  },
  actionBar(text) {
    const el = $('action-bar-msg');
    el.textContent = text;
    el.style.opacity = '1';
    clearTimeout(this._abT);
    this._abT = setTimeout(() => el.style.opacity = '0', 2200);
  },
  open() {
    $('chat-container').classList.remove('hidden-chat');
    $('chat-input-wrap').style.display = 'flex';
    const inp = $('chat-input');
    inp.value = '';
    document.exitPointerLock && document.exitPointerLock();
    setTimeout(() => inp.focus(), 0);
  },
  close() {
    $('chat-input-wrap').style.display = 'none';
    $('chat-input').blur();
    requestPointerLock();
  },
  submit() {
    const inp = $('chat-input');
    const text = netText(inp.value, NET_MAX_CHAT).trim();
    this.close();
    if (!text) return;
    if (text[0] === '/') Commands.run(text);
    else {
      const name = (G.net && G.net.myName) || 'Player';
      const msg = '<' + name + '> ' + text;
      Chat.add(msg);
      if (G.net) G.net.sendAll({ t: 'chat', msg });
    }
  },
};

const COMMANDS_HELP = [
  '/help — list commands',
  '/gamemode <survival|creative|spectator> — switch mode',
  '/difficulty <peaceful|easy|normal|hard> — set difficulty',
  '/time set <day|night|noon|midnight|N> — set world time',
  '/tp <x> <y> <z> — teleport',
  '/give <item> [count] — give item',
  '/seed — show world seed',
  '/weather <clear|rain|thunder> — change weather',
  '/summon <mob> [x y z] — spawn entity',
  '/kill — kill yourself',
  '/clear — clear inventory',
  '/spawnpoint — set respawn here',
  '/xp <n> — add experience',
  '/say <msg> — broadcast a message',
  '/dimension <overworld|nether|end> — travel',
  '/save — save the world now',
];

const Commands = {
  run(line) {
    const parts = line.slice(1).split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const p = G.player;
    const requireHost = () => {
      if (G.net && G.net.mode !== null && !G.net.isHostOrSingle) { Chat.add('§cOnly the host can use this command.'); return false; }
      return true;
    };
    switch (cmd) {
      case 'help': COMMANDS_HELP.forEach(h => Chat.add('§7' + h)); break;
      case 'gamemode': {
        const gm = parts[1];
        if (!['survival', 'creative', 'spectator', 'hardcore'].includes(gm)) { Chat.add('§cUsage: /gamemode <survival|creative|spectator>'); break; }
        p.gameMode = gm;
        p.flying = gm === 'creative' || gm === 'spectator';
        Chat.add('Game mode set to ' + gm);
        break;
      }
      case 'difficulty': {
        // world rules are host-authoritative (a guest's local change diverged silently)
        if (!requireHost()) break;
        const df = parts[1];
        if (!['peaceful', 'easy', 'normal', 'hard'].includes(df)) { Chat.add('§cUsage: /difficulty <peaceful|easy|normal|hard>'); break; }
        G.difficulty = df;
        Chat.add('§7Schwierigkeit: §f' + df);
        // host authority: guests adopt the new difficulty at once
        if (G.net && G.net.mode !== null) G.net.sendAll({ t: 'difficulty', d: df });
        break;
      }
      case 'time': {
        if (!requireHost()) break;
        if (parts[1] === 'set') {
          const map = { day: 1000, noon: 6000, night: 13000, midnight: 18000 };
          const t = map[parts[2]] !== undefined ? map[parts[2]] : parseInt(parts[2]);
          if (isNaN(t)) { Chat.add('§cUsage: /time set <day|night|noon|midnight|ticks>'); break; }
          G.world.time = t;
          if (G.net && G.net.isHostOrSingle) G.net.broadcastTime();
          Chat.add('Time set to ' + t);
        }
        break;
      }
      case 'tp': {
        const [x, y, z] = [parseFloat(parts[1]), parseFloat(parts[2]), parseFloat(parts[3])];
        if (isNaN(x) || isNaN(y) || isNaN(z)) { Chat.add('§cUsage: /tp <x> <y> <z>'); break; }
        TeleportPlayer(x, y, z);
        Chat.add(`Teleported to ${x} ${y} ${z}`);
        break;
      }
      case 'give': {
        const key = parts[1];
        if (I[key] === undefined) { Chat.add('§cUnknown item: ' + key + ' (use registry keys like iron_pickaxe)'); break; }
        const n = parseInt(parts[2]) || 1;
        p.addItem(I[key], n);
        Chat.add(`Gave ${n} × ${key}`);
        break;
      }
      case 'seed': Chat.add('Seed: ' + G.seed); break;
      case 'weather': {
        if (!requireHost()) break;
        const w = parts[1];
        if (w === 'clear') { G.rain = 0; G.thunder = 0; }
        else if (w === 'rain') { G.rain = .7; G.thunder = 0; }
        else if (w === 'thunder') { G.rain = 1; G.thunder = 1; }
        else { Chat.add('§cUsage: /weather <clear|rain|thunder>'); break; }
        Chat.add('Weather: ' + w);
        if (G.net) G.net.sendAll({ t: 'weather', rain: G.rain, thunder: G.thunder });
        break;
      }
      case 'summon': {
        const type = parts[1];
        if (!MOB_DEFS[type] || ['item', 'xp', 'arrow'].includes(type)) { Chat.add('§cUnknown mob: ' + type); break; }
        let x = p.x, y = p.y, z = p.z;
        if (parts[2] !== undefined) { x = +parts[2]; y = +parts[3]; z = +parts[4]; }
        spawnEntity(type, x, y, z);
        Chat.add('Summoned ' + type);
        break;
      }
      case 'kill': p.damage(1000, 'command'); break;
      case 'clear': p.slots.fill(null); UI.refreshHotbar(); Chat.add('Inventory cleared'); break;
      case 'spawnpoint': p.spawnPoint = [p.x, p.y, p.z]; Chat.add('Spawn point set'); break;
      case 'xp': { const n = parseInt(parts[1]) || 0; p.addXP(n); Chat.add('Added ' + n + ' XP'); break; }
      case 'say': Chat.add('§e[Server] ' + parts.slice(1).join(' ')); break;
      case 'dimension': {
        const map = { overworld: 0, nether: 1, end: 2 };
        const d = map[parts[1]];
        if (d === undefined) { Chat.add('§cUsage: /dimension <overworld|nether|end>'); break; }
        TeleportDimension(d, p.x, p.z);
        break;
      }
      case 'save': SaveSystem.save(); Chat.add('World saved'); break;
      default: Chat.add('§cUnknown command. Try /help');
    }
  },
};

// ============================================================================
// Net — transport-agnostic host/peer mesh
// ============================================================================
// Visibility model (fix for "A sees B but B doesn't see A"):
//  * Remote player avatars are owned EXCLUSIVELY by Net.remotePlayers. They
//    are NOT members of G.entities any more, so no world-entity lifecycle
//    (corpse cleanup after deathTime > 20, far-mob despawn > 140 blocks,
//    dimension travel clearing G.entities, world rebuild on welcome) can ever
//    remove them behind the network layer's back. The renderer draws them from
//    Net.renderList (built per frame by Net.prepareRender()).
//  * An avatar is only removed by an explicit 'left' or by the connection
//    timeout (NET_TIMEOUT_MS without ANY packet from that player — the same
//    30 s read-timeout pattern Minecraft's network stack uses).
//  * The join handshake is idempotent: a repeated 'join' (lost welcome) or a
//    snapshot from an unknown player always gets a (rate-limited) welcome, so a
//    lost packet can never leave one side stuck invisible.
//  * Snapshots carry the sender's dimension; avatars are only drawn in the
//    viewer's own dimension.
const NET_PROTO = 2;
const NET_TIMEOUT_MS = 30000;        // no packet for 30 s → player timed out
const NET_WELCOME_MIN_GAP_MS = 1000; // re-welcome rate limit per player
const NET_SNAP_DIST = 8;             // MC teleport threshold (EntityPositionSync)

// ---------- untrusted-input validation ----------
// Everything that arrives over BroadcastChannel / the relay / WebRTC is
// UNTRUSTED (OWASP: validate all input at the trust boundary). A malformed or
// hostile packet must never throw inside the game loop, corrupt chunk arrays
// (out-of-range indices, unknown block ids), or inject spoofed UI text.
const NET_MAX_COORD = 30000000;      // MC world border
const NET_MAX_NAME = 24, NET_MAX_CHAT = 256;
const netNum = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
const netInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
// strip control characters (incl. bidi overrides) and cap length
const netText = (v, max) => typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, max) : '';
// player names may not carry § colour codes (no spoofed "[Server]" lines)
const netName = (v) => netText(v, NET_MAX_NAME).replace(/§/g, '') || 'Player';
const netDim = (v) => v === 0 || v === 1 || v === 2;
function netValidBlock(o) {
  return netInt(o.x, -NET_MAX_COORD, NET_MAX_COORD) && netInt(o.z, -NET_MAX_COORD, NET_MAX_COORD) &&
    netInt(o.y, 0, WORLD_H - 1) && netInt(o.id, 0, BLOCKS.length - 1) && !!BLOCKS[o.id] &&
    (o.m === undefined || netInt(o.m, 0, 255)) && netDim(o.d === undefined ? 0 : o.d);
}
function netValidEditEntry(e) {
  if (!Array.isArray(e) || typeof e[0] !== 'string' || !Array.isArray(e[1])) return false;
  const p = e[0].split(',');
  if (p.length !== 3) return false;
  const x = +p[0], y = +p[1], z = +p[2];
  return netInt(x, -NET_MAX_COORD, NET_MAX_COORD) && netInt(y, 0, WORLD_H - 1) && netInt(z, -NET_MAX_COORD, NET_MAX_COORD) &&
    netInt(e[1][0], 0, BLOCKS.length - 1) && !!BLOCKS[e[1][0]] && (e[1][1] === undefined || netInt(e[1][1], 0, 255));
}
const netEdits = (arr) => Array.isArray(arr) ? arr.filter(netValidEditEntry) : [];
const TE_TYPES = new Set(['chest', 'furnace', 'crafting', 'brewing', 'anvil', 'sign', 'enchant']);
function netValidTEKey(k) {
  if (typeof k !== 'string' || k.length > 40 || !/^(\d\|)?-?\d+,-?\d+,-?\d+$/.test(k)) return false;
  const t = teKeyParse(k);
  return netDim(t.dim) && netInt(t.y, 0, WORLD_H - 1) && Math.abs(t.x) <= NET_MAX_COORD && Math.abs(t.z) <= NET_MAX_COORD;
}
// deep, bounded sanitize of an untrusted object; item stacks are re-validated
// against the registry (unknown ids / counts > stack size are dropped)
function netSanitizeDeep(root) {
  const walk = (v, depth) => {
    if (v === null || typeof v === 'boolean') return v;
    if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
    if (typeof v === 'string') return netText(v, 64);
    if (depth > 4 || typeof v !== 'object') return null;
    if (Array.isArray(v)) return v.slice(0, 64).map((x) => walk(x, depth + 1));
    if ('id' in v && 'count' in v) {
      const it = ITEMS[v.id];
      if (!Number.isInteger(v.id) || !it || !netInt(v.count, 1, it.stack || 64)) return null;
    }
    const out = {};
    let n = 0;
    for (const key of Object.keys(v)) {
      if (++n > 32 || key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      out[key] = walk(v[key], depth + 1);
    }
    return out;
  };
  return walk(root, 0);
}
function netSanitizeTE(te) {
  if (te === null) return null;
  if (!te || typeof te !== 'object' || !TE_TYPES.has(te.type)) return undefined;
  return netSanitizeDeep(te);
}
function netSanitizeStack(s) {
  if (!s || typeof s !== 'object') return null;
  const it = ITEMS[s.id];
  if (!Number.isInteger(s.id) || !it || !netInt(s.count, 1, it.stack || 64)) return null;
  const out = { id: s.id, count: s.count };
  if (netNum(s.dur, 0, 1e6)) out.dur = s.dur;
  if (s.ench && typeof s.ench === 'object') out.ench = netSanitizeDeep(s.ench);
  return out;
}

// all block edits of every dimension: {0: [...], 1: [...], 2: [...]}. The
// current world, cached dimension worlds and parked remote edits for
// dimensions that were never visited all count (used by welcome AND save —
// the old code only covered the current + cached worlds and sent the CURRENT
// dimension's edits as "the" edits: a host standing in the Nether pasted Nether
// blocks into the joining guest's Overworld)
function collectDimEdits() {
  const out = {};
  if (G.dimEdits) for (const d of Object.keys(G.dimEdits)) out[d] = G.dimEdits[d];
  if (typeof DIM_WORLDS !== 'undefined') for (const [d, w] of DIM_WORLDS) if (w && w.edits) out[d] = [...w.edits.entries()];
  if (G.world) out[G.dimension | 0] = [...G.world.edits.entries()];
  return out;
}

// single entry point for a fresh session — an old Net MUST be shut down first,
// otherwise its BroadcastChannel/WebSocket stay alive as a "ghost" peer that
// keeps receiving (and partially answering) traffic with a stale identity
function createNet() {
  if (G.net) { try { G.net.shutdown(); } catch (e) { console.warn('[net] shutdown of previous session failed', e); } }
  G.net = new Net();
  return G.net;
}

class Net {
  constructor() {
    this.mode = null;            // 'single' | 'bc-host' | 'bc-join' | 'rtc-host' | 'rtc-join' | 'ws'
    this.isHostOrSingle = true;
    this.hosting = false;        // explicitly hosting (Host button) — never adopts a foreign welcome
    this.myName = 'Player' + randInt(100, 999);
    this.myId = 'p' + Math.random().toString(36).slice(2, 9) + Math.random().toString(36).slice(2, 5);
    this.peers = new Map();      // id -> {name, lastSeen, welcomedAt}
    this.remotePlayers = new Map(); // id -> avatar (Entity, NOT in G.entities)
    this.renderList = [];        // avatars visible this frame (reused array)
    this.bc = null;
    this.dc = null;              // WebRTC datachannel (single peer P2P)
    this.ws = null;
    this.hostId = null;
    this.joined = false;
    this.posT = 0;
    this.timeT = 0;
    this._closing = false;
    this._midSeq = 0;
    this._seen = new Map();
    this._wsAttempt = 0;
    // relay session secret (proves on reconnect that this id is ours)
    this._wsKey = (() => { const b = new Uint8Array(16); crypto.getRandomValues(b); return [...b].map((x) => x.toString(16).padStart(2, '0')).join(''); })();
    // Lamport clock + last-writer-wins registers (Lamport 1978): every block
    // and container change is stamped (clock, senderId). All clients apply the
    // same total order, so concurrent writes (both clients simulating fluids,
    // crop growth, redstone, two players editing a chest) CONVERGE instead of
    // ending up permanently different on each screen.
    this.lamport = 0;
    this.blockVer = new Map();   // "d|x,y,z" -> [clock, sender]
    this.teVer = new Map();      // teKey -> [clock, sender]
    this.teOwner = new Map();    // teKey -> playerId using it right now
    this._teDirty = new Set();
    this._teFlushT = 0;
  }

  _stamp() { return ++this.lamport; }
  _observe(l) { if (netInt(l, 0, Number.MAX_SAFE_INTEGER) && l > this.lamport) this.lamport = l; }
  // true if (l, from) is newer than what we hold for key → record it
  _lww(map, key, l, from) {
    if (!netInt(l, 0, Number.MAX_SAFE_INTEGER)) return true; // pre-v2 peer: no clock, apply
    const cur = map.get(key);
    const f = String(from || '');
    if (cur && (cur[0] > l || (cur[0] === l && cur[1] >= f))) return false;
    map.set(key, [l, f]);
    return true;
  }

  log(msg, err) {
    const el = $('net-log');
    if (el) { mkEl('div', err ? 'err' : '', el, msg); el.scrollTop = el.scrollHeight; }
    if (err) console.warn('[net]', msg); else console.log('[net]', msg);
  }

  // ---------- transport: send to all connected peers ----------
  // Every transport here is a BROADCAST medium (BroadcastChannel, the relay
  // room, the single RTC datachannel) — one send reaches everyone. The old
  // extra per-peer reply loop sent every packet N+1 times over the relay
  // (bandwidth + JSON.parse CPU on every receiver) for zero benefit.
  sendAll(obj) {
    if (this._closing && obj.t !== 'left') return;
    this._midSeq++;
    // dedup id scoped to the sender (a reload restarts the counter at 1)
    obj._mid = this.myId + '-' + this._midSeq;
    obj._from = this.myId;
    const s = JSON.stringify(obj);
    this.bytesOut = (this.bytesOut || 0) + s.length; // F3 traffic meter
    if (this.bc) { try { this.bc.postMessage(obj); } catch (e) { } }
    if (this.dc && this.dc.readyState === 'open') { try { this.dc.send(s); } catch (e) { } }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) { try { this.ws.send(s); } catch (e) { } }
  }

  broadcastBlock(x, y, z, id, m) {
    if (!this || this.mode === null) return;
    const d = G.dimension | 0;
    const l = this._stamp();
    this.blockVer.set(d + '|' + x + ',' + y + ',' + z, [l, this.myId]);
    // batched: fluids/explosions change dozens of blocks per tick — one frame
    // per tick instead of one per block (relay rate limit, per-frame overhead)
    (this._blockBatch || (this._blockBatch = [])).push([d, x, y, z, id, m | 0, l]);
    if (this._blockBatch.length >= 512) this.flushBlocks();
  }
  flushBlocks() {
    const b = this._blockBatch;
    if (!b || !b.length) return;
    this._blockBatch = [];
    this.sendAll({ t: 'blocks', b });
  }
  broadcastTime() { this.sendAll({ t: 'time', time: G.world.time, dim: G.dimension }); }

  // ---------- handshake ----------
  buildWelcome(to) {
    return {
      t: 'welcome', v: NET_PROTO, to, id: this.myId, name: this.myName,
      seed: G.seed, time: G.world ? G.world.time : 6000, mode: G.gameMode, difficulty: G.difficulty || 'normal',
      lamport: this.lamport,
      dimEdits: collectDimEdits(),
      // legacy field for pre-v2 guests: always the OVERWORLD edits
      edits: (collectDimEdits()[0]) || [],
      tes: this.serializeTEs(),
      rain: G.rain, thunder: G.thunder,
    };
  }
  // idempotent + rate-limited: safe to call for every join retry / unknown snapshot
  sendWelcome(id, reply) {
    if (!G.world) return; // host still building its world — the guest's join retry asks again
    const peer = this.peers.get(id);
    const now = performance.now();
    if (peer && peer.welcomedAt && now - peer.welcomedAt < NET_WELCOME_MIN_GAP_MS) return;
    if (peer) peer.welcomedAt = now;
    const w = this.buildWelcome(id);
    if (reply) reply(w); else this.sendAll(w);
  }
  // register (or refresh) a peer on the host; returns true if it is new
  touchPeer(id, name) {
    let peer = this.peers.get(id);
    const isNew = !peer;
    if (isNew) { peer = { name, lastSeen: performance.now(), welcomedAt: 0 }; this.peers.set(id, peer); }
    peer.lastSeen = performance.now();
    if (name) peer.name = name;
    return isNew;
  }
  // only an actual host answers handshakes. Manual relay mode (no explicit
  // host): deterministic tie-break so two "host-ish" clients never swap worlds
  _answersHandshake(otherId) {
    if (!this.isHostOrSingle || this.mode === null) return false;
    if (this.hosting) return true;
    return this.mode === 'ws' && !this.joined && String(this.myId) < String(otherId);
  }

  // ---------- receive dispatcher ----------
  onMessage(obj, reply) {
    if (!obj || typeof obj !== 'object' || this.mode === null) return;
    if (obj._from === this.myId) return;
    // dedup for dual-transport clients (BC + relay deliver the same frame twice)
    if (obj._mid) {
      if (this._seen.has(obj._mid)) return;
      this._seen.set(obj._mid, 1);
      if (this._seen.size > 2000) { const it = this._seen.keys(); for (let i = 0; i < 1000; i++) this._seen.delete(it.next().value); }
    }
    // any packet from a known player counts as liveness (MC keep-alive semantics)
    const src = obj._from || obj.id;
    if (src) {
      const rp = this.remotePlayers.get(src);
      if (rp) rp.lastSeen = performance.now();
      const pr = this.peers.get(src);
      if (pr) pr.lastSeen = performance.now();
    }
    switch (obj.t) {
      case 'host-here': {
        // discovery announce (BroadcastChannel)
        if (this.mode === 'bc-join' && !this.joined) {
          this.hostId = obj.id;
          reply && reply({ t: 'join', v: NET_PROTO, id: this.myId, name: this.myName });
          this.log('Found host — joining...');
        }
        break;
      }
      case 'join': {
        if (typeof obj.id !== 'string' || obj.id === this.myId || !this._answersHandshake(obj.id)) break;
        obj.name = netName(obj.name);
        const isNew = this.touchPeer(obj.id, obj.name);
        // ALWAYS answer — a repeated join means our previous welcome was lost
        this.sendWelcome(obj.id, reply);
        if (isNew) Chat.add(T('chat.joined', { name: obj.name || 'Player' }));
        this.ensureRemotePlayer(obj.id, obj.name);
        break;
      }
      case 'welcome': {
        // adopt only OUR welcome. to === 'rtc' is the RTC datachannel convention.
        if (obj.to !== undefined && obj.to !== this.myId && obj.to !== 'rtc') break;
        if (this.hosting) break; // an explicit host never gives up its own world
        if (!netNum(obj.seed, -4294967296, 4294967296)) break;
        // normalize the untrusted world payload once
        {
          const de = {};
          if (obj.dimEdits && typeof obj.dimEdits === 'object') for (const d of [0, 1, 2]) if (obj.dimEdits[d]) de[d] = netEdits(obj.dimEdits[d]);
          if (!de[0]) de[0] = netEdits(obj.edits);
          obj.dimEdits = de;
          obj.edits = de[0];
          obj.time = netNum(obj.time, 0, 1e12) ? obj.time : 6000;
          obj.rain = netNum(obj.rain, 0, 1) ? obj.rain : 0;
          obj.thunder = obj.thunder ? 1 : 0;
          if (!['survival', 'creative', 'spectator', 'hardcore', 'adventure'].includes(obj.mode)) obj.mode = 'survival';
          if (!['peaceful', 'easy', 'normal', 'hard'].includes(obj.difficulty)) obj.difficulty = 'normal';
          obj.name = netName(obj.name);
          this._observe(obj.lamport);
        }
        const resync = this.joined && obj.id === this.hostId;
        this.hostId = obj.id;
        this.isHostOrSingle = false;
        this.joined = true;
        clearInterval(this._joinRetry);
        if (!G.world || (G.seed >>> 0) !== (obj.seed >>> 0)) {
          this.blockVer.clear(); this.teVer.clear(); this.teOwner.clear();
          joinWorldFromHost(obj);
        } else {
          // other dimensions: replace their edit lists (cached worlds get the
          // differing blocks applied, unvisited ones are parked)
          for (const d of [0, 1, 2]) {
            if (d === (G.dimension | 0) || !obj.dimEdits[d]) continue;
            const dw = DIM_WORLDS.get(d);
            if (dw) {
              for (const [k, v] of obj.dimEdits[d]) {
                const cur = dw.edits.get(k);
                if (cur && cur[0] === v[0] && (cur[1] || 0) === (v[1] || 0)) continue;
                dw.edits.set(k, [v[0], v[1] || 0]);
                const [ex, ey, ez] = k.split(',').map(Number);
                dw.setBlock(ex, ey, ez, v[0], v[1] || 0, { noEdit: true, noNet: true });
              }
            } else { G.dimEdits = G.dimEdits || {}; G.dimEdits[d] = obj.dimEdits[d]; }
          }
          // same world already here: apply ONLY the blocks that differ (a
          // re-welcome after a dropped connection must not re-light/remesh
          // thousands of unchanged edits)
          const next = new Map(obj.dimEdits[G.dimension | 0] || []);
          const prev = G.world.edits;
          G.world.edits = next;
          for (const [k, v] of next) {
            const cur = prev.get(k);
            if (cur && cur[0] === v[0] && (cur[1] || 0) === (v[1] || 0)) continue;
            const [ex, ey, ez] = k.split(',').map(Number);
            G.world.setBlock(ex, ey, ez, v[0], v[1], { noEdit: true, noNet: true });
          }
          G.world.time = obj.time;
          G.rain = obj.rain; G.thunder = obj.thunder;
          G.gameMode = obj.mode || G.gameMode;
          if (G.player) G.player.gameMode = G.gameMode;
          if (obj.difficulty) G.difficulty = obj.difficulty;
          if (G.state === 'title') {
            showScreen(null);
            G.state = 'playing';
            if (G.player) G.player.spawnGrace = 100;
            UI.refreshHotbar();
            requestPointerLock();
          }
        }
        this.deserializeTEs(Array.isArray(obj.tes) ? obj.tes : []);
        const val = document.getElementById('mp-code-value');
        if (val) val.textContent = this.roomCode;
        this.ensureRemotePlayer(obj.id, obj.name);
        if (resync) { this.log('Resynced with host'); break; }
        this.log('Connected! World seed: ' + obj.seed);
        Chat.add('§aConnected to ' + obj.name + "'s world");
        Chat.add(T('chat.mode_line', { mode: (G.gameMode || 'survival'), diff: (G.difficulty || 'normal') }));
        break;
      }
      case 'pos': {
        if (typeof obj.id !== 'string' || obj.id.length > 32 || obj.id === this.myId) break;
        if (!netNum(obj.x, -NET_MAX_COORD, NET_MAX_COORD) || !netNum(obj.y, -4096, 4096) || !netNum(obj.z, -NET_MAX_COORD, NET_MAX_COORD) ||
          !netNum(obj.yaw, -1e4, 1e4) || !netNum(obj.pitch, -10, 10)) break;
        if (obj.dim !== undefined && !netDim(obj.dim)) break;
        if (!netNum(obj.sp, 0, 100)) obj.sp = 0;
        obj.name = netName(obj.name);
        // handshake healing: data from a player the host doesn't know means the
        // join was lost (relay restart, connect race) → welcome immediately
        if (this._answersHandshake(obj.id)) {
          if (this.touchPeer(obj.id, obj.name)) Chat.add(T('chat.joined', { name: obj.name || 'Player' }));
          if (!this.peers.get(obj.id).welcomedAt) this.sendWelcome(obj.id, reply);
        }
        const ent = this.ensureRemotePlayer(obj.id, obj.name);
        if (ent) this.applySnapshot(ent, obj);
        break;
      }
      case 'blocks': {
        if (!Array.isArray(obj.b) || obj.b.length > 4096) break;
        for (const e of obj.b) {
          if (!Array.isArray(e) || e.length < 7) continue;
          this.onMessage({ t: 'block', d: e[0], x: e[1], y: e[2], z: e[3], id: e[4], m: e[5], l: e[6], _from: obj._from }, null);
        }
        break;
      }
      case 'block': {
        if (!netValidBlock(obj)) break;
        const d = obj.d | 0;
        this._observe(obj.l);
        if (!this._lww(this.blockVer, d + '|' + obj.x + ',' + obj.y + ',' + obj.z, obj.l, obj._from)) break; // a newer write already won
        obj.d = d; obj.m = obj.m | 0;
        applyRemoteBlock(obj);
        break;
      }
      case 'chat': {
        const msg = netText(obj.msg, NET_MAX_CHAT);
        if (msg) Chat.add(msg);
        break;
      }
      case 'time':
        if (this.isHostOrSingle || !G.world || !netNum(obj.time, 0, 1e12)) break;
        G.world.time = obj.time;
        // the periodic sync also carries weather → late or lost weather
        // packets heal within 5 s
        if (netNum(obj.rain, 0, 1)) { G.rain = obj.rain; G.thunder = obj.thunder ? 1 : 0; }
        break;
      case 'difficulty':
        if (!this.isHostOrSingle && ['peaceful', 'easy', 'normal', 'hard'].includes(obj.d)) {
          G.difficulty = obj.d;
          Chat.add('§7Schwierigkeit: §f' + obj.d);
        }
        break;
      case 'weather':
        if (this.isHostOrSingle || !netNum(obj.rain, 0, 1)) break; // host-authoritative
        G.rain = obj.rain; G.thunder = obj.thunder ? 1 : 0;
        break;
      case 'te': {
        if (!netValidTEKey(obj.k)) break;
        const te = netSanitizeTE(obj.te);
        if (te === undefined) break;
        this._observe(obj.l);
        // ownership: whoever has the container open simulates it
        if (obj.own) this.teOwner.set(obj.k, String(obj._from || ''));
        else if (this.teOwner.get(obj.k) === obj._from) this.teOwner.delete(obj.k);
        if (!this._lww(this.teVer, obj.k, obj.l, obj._from)) break;
        this.applyTE(obj.k, te);
        break;
      }
      default:
        if (ENT_MSG_TYPES.has(obj.t)) EntSync.onMessage(this, obj);
        break;
      case 'left': {
        if (typeof obj.id !== 'string' || obj.id === this.myId) break;
        // a relay-originated 'left' (no _from) is trusted; a peer may only announce ITSELF
        if (obj._from && obj._from !== obj.id) break;
        this.removeRemotePlayer(obj.id, obj.name, true);
        break;
      }
    }
  }

  // MC-style snapshot interpolation state update for one received 'pos'
  applySnapshot(ent, obj) {
    const now = performance.now();
    const dim = obj.dim | 0;
    const wasDead = ent.dead;
    ent.dead = !!obj.d;               // MC: the remote model tips over when the player dies
    if (!ent.dead || !wasDead) ent.deathTime = 0;
    const dimChanged = ent.dim !== dim;
    ent.dim = dim;
    if (obj.name && obj.name !== ent.nameTag) ent.nameTag = obj.name;
    const jump = ent.hasPos ? Math.hypot(obj.x - ent.tx, obj.y - ent.ty, obj.z - ent.tz) : Infinity;
    // snap (no glide): first snapshot, dimension change, respawn (MC
    // respawn = position sync), explicit teleport flag, or > 8 blocks
    if (!ent.hasPos || dimChanged || obj.snap || (wasDead && !ent.dead) || jump > NET_SNAP_DIST) {
      ent.x = ent.sx = ent.tx = obj.x;
      ent.y = ent.sy = ent.ty = obj.y;
      ent.z = ent.sz = ent.tz = obj.z;
      ent.prevSnapGap = 50;
      ent.snapT = now;
      ent.syaw = ent.tyaw = obj.yaw + Math.PI;
      ent.yaw = ent.yawO = ent.tyaw;
    } else if (now - ent.snapT < 25) {
      // burst coalescing (throttled sender flushes many snapshots at once):
      // keep the slide's start, move only the target
      ent.tx = obj.x; ent.ty = obj.y; ent.tz = obj.z;
      ent.tyaw = obj.yaw + Math.PI;
    } else {
      ent.prevSnapGap = Math.min(1000, Math.max(50, now - ent.snapT));
      this._sample(ent, now);           // continue from where the avatar IS
      ent.sx = ent.x; ent.sy = ent.y; ent.sz = ent.z; ent.syaw = ent.yaw;
      ent.tx = obj.x; ent.ty = obj.y; ent.tz = obj.z;
      // +π: the humanoid model's front is (sin(yaw), cos(yaw)), the player's
      // view direction is (-sin(yaw), -cos(yaw))
      ent.tyaw = obj.yaw + Math.PI;
      ent.snapT = now;
    }
    ent.hasPos = true;
    ent.gm = ['survival', 'creative', 'spectator', 'hardcore', 'adventure'].includes(obj.gm) ? obj.gm : 'survival';
    ent.hi = netInt(obj.hi, -1, ITEMS.length - 1) ? obj.hi : -1;
    ent.tpitch = obj.pitch;
    ent.walkSpeed = obj.sp || 0;
    if (obj.sw) ent.swingT2 = 10;
    ent.lastSeen = now;
  }

  // interpolated pose at time `now` (constant-speed slide over the observed gap)
  _sample(e, now) {
    if (!e.hasPos) return;
    const interval = Math.min(1000, Math.max(50, e.prevSnapGap || 50));
    const a = Math.min(1, Math.max(0, (now - (e.snapT || now)) / interval));
    e.x = e.sx + (e.tx - e.sx) * a;
    e.y = e.sy + (e.ty - e.sy) * a;
    e.z = e.sz + (e.tz - e.sz) * a;
    let dyaw = e.tyaw - e.syaw;
    while (dyaw > Math.PI) dyaw -= Math.PI * 2;
    while (dyaw < -Math.PI) dyaw += Math.PI * 2;
    e.yaw = e.syaw + dyaw * a;
    e.pitch = e.tpitch ?? e.pitch;
  }

  isAvatarVisible(e) {
    return e.hasPos && (e.dim | 0) === (G.dimension | 0) && !(e.dead && e.deathTime > 20);
  }

  // called once per rendered frame: frame-accurate interpolation (not
  // tick-sampled) + the list of avatars the renderer should draw
  prepareRender(now) {
    const list = this.renderList;
    list.length = 0;
    for (const e of this.remotePlayers.values()) {
      if (!e.dead) this._sample(e, now);
      e.rx = e.x; e.ry = e.y; e.rz = e.z;
      e.yawO = e.yaw;                   // pose is already frame-interpolated
      if (this.isAvatarVisible(e)) list.push(e);
    }
    return list;
  }

  serializeTEs() {
    const out = [];
    if (G.tileEntities) for (const [k, te] of G.tileEntities) out.push([k, te]);
    return out;
  }
  deserializeTEs(arr) {
    for (const e of arr) {
      if (!Array.isArray(e) || !netValidTEKey(e[0])) continue;
      const te = netSanitizeTE(e[1]);
      if (te) this.applyTE(e[0], te);
    }
  }
  // apply IN PLACE: an open container UI keeps its reference to the TE object,
  // so a remote change shows up immediately instead of being overwritten by
  // the stale copy when the UI closes
  applyTE(k, te) {
    if (!G.tileEntities) return;
    const cur = G.tileEntities.get(k);
    if (te === null) {
      G.tileEntities.delete(k);
      if (UI.openTEPos === k && UI.isOpen()) UI.closeContainer();
    } else if (cur && cur.type === te.type) {
      for (const key of Object.keys(cur)) delete cur[key];
      Object.assign(cur, te);
      if (UI.openTE === cur && UI.isOpen()) {
        if (cur.type === 'furnace' && UI.paintFurnace) UI.paintFurnace();
        else if (cur.type === 'brewing' && UI.paintBrewing) UI.paintBrewing();
        if (UI.refreshOpen) UI.refreshOpen();
      }
    } else {
      G.tileEntities.set(k, te);
    }
    const t = teKeyParse(k);
    if (G.world && t.dim === (G.dimension | 0)) {
      const c = G.world.getChunk(t.x >> 4, t.z >> 4);
      if (c) c.dirty = true;
    }
  }

  // ---------- container ownership (one simulator per container) ----------
  _sendTE(key, own) {
    if (this.mode === null) return;
    const te = G.tileEntities.has(key) ? G.tileEntities.get(key) : null;
    const l = this._stamp();
    this.teVer.set(key, [l, this.myId]);
    this.sendAll({ t: 'te', k: key, te, l, own: own ? 1 : 0 });
  }
  claimTE(key) { this.teOwner.set(key, this.myId); this._sendTE(key, true); }
  releaseTE(key) {
    if (this.teOwner.get(key) === this.myId) this.teOwner.delete(key);
    this._teDirty.delete(key);
    this._sendTE(key, false);
  }
  markTEDirty(key) { this._teDirty.add(key); }
  // the player using a container simulates it; otherwise the nearest player
  // in that dimension (ties → lowest id). Every client evaluates the same rule
  isTEAuthority(key, x, z) {
    const owner = this.teOwner.get(key);
    if (owner) {
      if (owner === this.myId) return true;
      if (this.remotePlayers.has(owner)) return false;
      this.teOwner.delete(key); // owner left / timed out
    }
    const dim = G.dimension | 0;
    const p = G.player;
    if (!p) return false;
    let best = Math.hypot(p.x - x, p.z - z), bestId = this.myId;
    for (const e of this.remotePlayers.values()) {
      if (!e.hasPos || e.dead || (e.dim | 0) !== dim) continue;
      const d = Math.hypot(e.x - x, e.z - z);
      if (d < best - 0.5 || (Math.abs(d - best) <= 0.5 && e.remoteId < bestId)) { best = d; bestId = e.remoteId; }
    }
    return bestId === this.myId;
  }

  ensureRemotePlayer(id, name) {
    if (!id || id === this.myId) return null;
    let e = this.remotePlayers.get(id);
    if (!e) {
      const def = Object.assign({}, MOB_DEFS.player_remote, { model: 'humanoid' });
      // no position yet — hasPos stays false until the first snapshot, so the
      // avatar never flashes up at the viewer's own position
      e = new Entity('player_remote', 0, -1000, 0, def, {});
      e.remoteId = id;
      e.hittable = false;
      e.isRemotePlayer = true;
      e.noAI = true;
      e.hasPos = false;
      e.dim = 0;
      e.sx = e.tx = e.x; e.sy = e.ty = e.y; e.sz = e.tz = e.z;
      e.syaw = e.tyaw = e.yaw;
      e.snapT = 0;
      e.lastSeen = performance.now();
      this.remotePlayers.set(id, e);
    }
    if (name) e.nameTag = name;
    return e;
  }

  removeRemotePlayer(id, name, announce) {
    const e = this.remotePlayers.get(id);
    const peer = this.peers.get(id);
    if (!e && !peer) return; // duplicate left (client shutdown + relay close) → chat once only
    this.remotePlayers.delete(id);
    this.peers.delete(id);
    for (const [k, owner] of this.teOwner) if (owner === id) this.teOwner.delete(k);
    EntSync.onPlayerRemoved(this, id);
    if (e) { const i = this.renderList.indexOf(e); if (i >= 0) this.renderList.splice(i, 1); }
    if (announce) Chat.add(T('chat.left', { name: name || (e && e.nameTag) || (peer && peer.name) || 'Player' }));
    // the HOST is gone (quit or timed out): a guest must not keep playing a
    // world nobody serves any more (MC: "Connection lost") — back to the title
    if (id === this.hostId && this.joined && !this.hosting && G.net === this) {
      setTimeout(() => {
        if (G.net !== this) return;
        quitToTitle();
        Chat.add('§cVerbindung zum Host verloren — die Welt wurde geschlossen.');
      }, 0);
    }
  }

  // ---------- BroadcastChannel mode ----------
  startBC(host, code) {
    this.mode = host ? 'bc-host' : 'bc-join';
    this.isHostOrSingle = host;
    this.hosting = !!host;
    if (host && !this.roomCode) {
      const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      const rnd = new Uint32Array(6);
      crypto.getRandomValues(rnd);
      this.roomCode = '';
      for (let i = 0; i < 6; i++) this.roomCode += chars[rnd[i] % chars.length];
    } else if (code) this.roomCode = code.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    if (!this.roomCode || this.roomCode.length < 4) {
      if (!host) { this._discoveryJoin = true; this.roomCode = 'LAN'; }
      else this.roomCode = 'DEFAULT';
    }
    this.bc = new BroadcastChannel('webcraft-' + this.roomCode);
    this._bindChannel();
    if (host) {
      this._disco = new BroadcastChannel('webcraft-LAN');
      this._disco.onmessage = (ev) => {
        const obj = ev.data;
        if (obj && obj.t === 'discover') {
          try { this._disco.postMessage({ t: 'host-here', id: this.myId, name: this.myName, ch: this.roomCode, playing: G.state === 'playing' }); } catch (e) { }
        }
      };
      this._announce = setInterval(() => {
        try {
          const m = { t: 'host-here', id: this.myId, name: this.myName, ch: this.roomCode, playing: G.state === 'playing' };
          this.bc.postMessage(m);
          this._disco.postMessage(m);
        } catch (e) { }
      }, 1500);
      this.log(T('net.hosting'));
      const val = document.getElementById('mp-code-value');
      if (val) val.textContent = this.roomCode;
      Chat.add(T('net.mp_code_chat', { code: this.roomCode }));
    } else {
      this.log(T('net.searching'));
      if (this._discoveryJoin) {
        setTimeout(() => { try { this.bc && this.bc.postMessage({ t: 'discover', id: this.myId }); } catch (e) { } }, 120);
      } else {
        // coded join: request membership directly and retry until the host
        // answers. The host re-sends the welcome on every retry, so a lost
        // welcome heals within 1.5 s instead of never.
        this.sendAll({ t: 'join', v: NET_PROTO, id: this.myId, name: this.myName });
        this._joinRetry = setInterval(() => {
          if (this.joined || this.mode === null) { clearInterval(this._joinRetry); return; }
          this.sendAll({ t: 'join', v: NET_PROTO, id: this.myId, name: this.myName });
        }, 1500);
      }
      setTimeout(() => { if (!this.joined && this.mode !== null) this.log(T('net.no_host_yet'), true); }, 4000);
      setTimeout(() => {
        if (!this.joined && this.mode !== null && G.net === this && G.state === 'title') {
          showScreen('multiplayer-screen');
          Chat.add(T('net.no_host_title'));
        }
      }, 8000);
    }
  }

  _bindChannel() {
    const bc = this.bc;
    bc.onmessage = (ev) => {
      if (bc !== this.bc) return; // late event of a channel we already left
      const obj = ev.data;
      if (!obj || typeof obj !== 'object') return;
      const reply = (o) => { try { this.bc.postMessage({ ...(typeof o === 'string' ? JSON.parse(o) : o), _to: obj.id }); } catch (e) { } };
      if (obj._to && obj._to !== this.myId) return; // unicast for someone else
      if (this._discoveryJoin && obj.t === 'host-here' && obj.ch && obj.ch !== this.roomCode) {
        if (this._triedHosts && this._triedHosts.has(obj.ch) && !obj.playing) return;
        this._triedHosts = this._triedHosts || new Set();
        this._discoveryJoin = false;
        try { this.bc.close(); } catch (e) { }
        this.roomCode = obj.ch;
        try { this.bc = new BroadcastChannel('webcraft-' + this.roomCode); } catch (e) { return; }
        this._bindChannel();
        this._triedHosts.add(this.roomCode);
        this.log(T('net.found', { code: this.roomCode }));
        this.sendAll({ t: 'join', v: NET_PROTO, id: this.myId, name: this.myName });
        // keep asking until welcomed (idempotent on the host)
        clearInterval(this._joinRetry);
        this._joinRetry = setInterval(() => {
          if (this.joined || this.mode === null) { clearInterval(this._joinRetry); return; }
          this.sendAll({ t: 'join', v: NET_PROTO, id: this.myId, name: this.myName });
        }, 1000);
        setTimeout(() => {
          if (!this.joined && G.net === this && this.mode === 'bc-join') {
            this.log(T('net.not_answering'));
            clearInterval(this._joinRetry);
            try { this.bc.close(); } catch (e) { }
            this.roomCode = 'LAN';
            this.bc = new BroadcastChannel('webcraft-LAN');
            this._bindChannel();
            this._discoveryJoin = true;
            setTimeout(() => { try { this.bc && this.bc.postMessage({ t: 'discover', id: this.myId }); } catch (e) { } }, 120);
          }
        }, 4000);
        return;
      }
      this.onMessage(obj, reply);
    };
    bc.onmessageerror = () => this.log('BroadcastChannel: message could not be deserialized', true);
  }

  // ---------- WebRTC manual mode ----------
  async startRTC(host) {
    this.mode = host ? 'rtc-host' : 'rtc-join';
    this.isHostOrSingle = host;
    this.hosting = !!host;
    this.rtcPC = new RTCPeerConnection({
      // MDN RTCIceServer `urls` syntax; STUN covers most home NATs. A TURN
      // relay is the documented remedy for symmetric NATs.
      iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }],
    });
    const area = $('sdp-area');
    this.rtcPC.ondatachannel = (ev) => this.setupDC(ev.channel);
    this.rtcPC.onconnectionstatechange = () => {
      const st = this.rtcPC && this.rtcPC.connectionState;
      if (st === 'failed' || st === 'disconnected') this.log('WebRTC: ' + st, true);
    };
    if (host) {
      this.dc = this.rtcPC.createDataChannel('game', { ordered: true });
      this.setupDC(this.dc);
      const offer = await this.rtcPC.createOffer();
      await this.rtcPC.setLocalDescription(offer);
      this.log('Creating invite code (gather ICE candidates)...');
      await this.waitForIce(this.rtcPC);
      area.value = btoa(JSON.stringify(this.rtcPC.localDescription));
      this.log('Invite code ready — copy it to your friend.');
    }
  }
  async rtcJoinWithCode(code) {
    const desc = JSON.parse(atob(code.trim()));
    await this.rtcPC.setRemoteDescription(desc);
    const answer = await this.rtcPC.createAnswer();
    await this.rtcPC.setLocalDescription(answer);
    await this.waitForIce(this.rtcPC);
    $('sdp-area').value = btoa(JSON.stringify(this.rtcPC.localDescription));
    this.log('Answer code generated — send it back to the host and let them press Apply.');
  }
  async rtcHostApplyCode(code) {
    const desc = JSON.parse(atob(code.trim()));
    await this.rtcPC.setRemoteDescription(desc);
    this.log('Connected! Applying world...');
    const sendWelcome = () => this.sendAll(this.buildWelcome('rtc'));
    if (this.dc && this.dc.readyState === 'open') sendWelcome();
    else if (this.dc) this.dc.addEventListener('open', sendWelcome, { once: true });
  }
  waitForIce(pc) {
    return new Promise((resolve) => {
      if (pc.iceGatheringState === 'complete') return resolve();
      const check = () => { if (pc.iceGatheringState === 'complete') { cleanup(); resolve(); } };
      const cleanup = () => { clearTimeout(t); pc.removeEventListener('icegatheringstatechange', check); };
      pc.addEventListener('icegatheringstatechange', check);
      const t = setTimeout(() => { cleanup(); resolve(); }, 4000); // don't wait forever
    });
  }
  setupDC(dc) {
    this.dc = dc;
    dc.onmessage = (ev) => {
      let obj;
      try { obj = JSON.parse(ev.data); } catch (e) { return; }
      this.onMessage(obj, null);
    };
    dc.onopen = () => this.log('DataChannel open — connected!');
    dc.onclose = () => this.log('DataChannel closed', true);
  }

  // ---------- WebSocket relay ----------
  connectWS(url) {
    if (this._closing) return;
    if (!url || url === 'undefined') { this.log('Relay-URL ungültig — Internet-Modus übersprungen.', true); return; }
    this._wsUrl = url;
    this._roomJoined = false;
    // never leave a previous socket alive: a zombie socket stays a member of
    // the relay room with OUR id and later produces a bogus 'left' for us
    const prev = this.ws;
    if (prev) {
      prev.onopen = prev.onmessage = prev.onclose = prev.onerror = null;
      try { prev.close(1000, 'reconnect'); } catch (e) { }
    }
    // first connect without a BroadcastChannel = manual relay mode. A reconnect
    // must NOT reset the role (a guest would turn back into a host).
    if (this.mode === null && !this.bc) { this.mode = 'ws'; this.isHostOrSingle = true; }
    let ws;
    try { ws = new WebSocket(url); } catch (e) { this.log('WS error: ' + e.message, true); this.scheduleWsReconnect(); return; }
    this.ws = ws;
    ws.onopen = () => {
      if (ws !== this.ws) return;
      this.log(T('net.relay_connected', { room: (this.roomCode || 'default') }));
      ws.send(JSON.stringify({ t: 'join-room', v: NET_PROTO, room: 'webcraft-' + (this.roomCode || 'default'), id: this.myId, name: this.myName, key: this._wsKey }));
      setTimeout(() => {
        if (ws === this.ws && ws.readyState === WebSocket.OPEN && !this._roomJoined) this.log(T('net.relay_unexpected'), true);
      }, 3000);
      // coded join / re-join after reconnect: ask immediately (idempotent)
      if (!this.hosting && !this.isHostOrSingle) this.sendAll({ t: 'join', v: NET_PROTO, id: this.myId, name: this.myName });
      this.posT = 0; // announce our position right away after (re)connecting
    };
    ws.onmessage = (ev) => {
      if (ws !== this.ws) return;
      let obj;
      try { obj = JSON.parse(ev.data); } catch (e) { return; }
      if (!obj || typeof obj !== 'object') return;
      if (obj.t === 'room-joined') { this._roomJoined = true; this._wsAttempt = 0; this.log(T('net.relay_room')); return; }
      if (obj.t === 'room-full') { this.log('Raum ist voll (max. Spielerzahl erreicht).', true); this._closing = true; return; }
      if (obj.t === 'id-taken') { this.log('Relay: Spieler-ID bereits vergeben — bitte neu beitreten.', true); this._closing = true; return; }
      if (obj._to && obj._to !== this.myId) return; // unicast for someone else (old relays broadcast it)
      this.onMessage(obj, (o) => {
        try { ws.send(JSON.stringify({ ...(typeof o === 'string' ? JSON.parse(o) : o), _to: obj._from || obj.id })); } catch (e) { }
      });
    };
    ws.onclose = (ev) => {
      if (ws !== this.ws) return;
      this.log(T('net.relay_disconnected') + (ev && ev.code ? ' (' + ev.code + ')' : ''), true);
      this.scheduleWsReconnect();
    };
    ws.onerror = () => { if (ws === this.ws) this.log(T('net.relay_error'), true); };
  }

  // exponential backoff with full jitter (Render free instances spin down /
  // restart — a thundering herd of instant reconnects must be avoided)
  scheduleWsReconnect() {
    if (this._closing || !this._wsUrl || this.mode === null) return;
    clearTimeout(this._wsReconnectT);
    const n = Math.min(this._wsAttempt++, 6);
    const delay = 400 + Math.random() * Math.min(15000, 500 * 2 ** n);
    this._wsReconnectT = setTimeout(() => {
      if (this._closing || this.mode === null) return;
      this.log(T('net.relay_retry'));
      this.connectWS(this._wsUrl);
    }, delay);
  }

  // ---------- per-tick sync (20 TPS, also in hidden tabs via the worker clock) ----------
  tick() {
    if (this.mode === null) return;
    // host is the clock authority — periodic sync keeps day/night aligned
    if (++this.timeT >= 100) {
      this.timeT = 0;
      if (this.isHostOrSingle && G.world) this.sendAll({ t: 'time', time: G.world.time, dim: G.dimension, rain: G.rain || 0, thunder: G.thunder ? 1 : 0 });
    }
    // containers this client simulates: publish changes at most 2×/s
    if (++this._teFlushT >= 10) {
      this._teFlushT = 0;
      for (const k of this._teDirty) this._sendTE(k, this.teOwner.get(k) === this.myId);
      this._teDirty.clear();
    }
    // snapshots in EVERY in-game state (playing, menus, containers, death
    // screen) — MC keeps sending, and the snapshot doubles as keep-alive
    if (--this.posT <= 0 && G.player && G.state !== 'title' && G.state !== 'loading') {
      this.posT = 1; // 20 Hz
      const p = G.player;
      const r2 = (v) => Math.round(v * 100) / 100;
      const pkt = {
        t: 'pos', id: this.myId, name: this.myName, dim: G.dimension | 0,
        x: r2(p.x), y: r2(p.y), z: r2(p.z),
        yaw: r2(p.yaw), pitch: r2(p.pitch),
        sp: r2(Math.hypot(p.vx, p.vz)), sw: p.swingT > .5 ? 1 : 0,
        d: p.dead ? 1 : 0,
        gm: p.gameMode || G.gameMode || 'survival',
        hi: (p.getHeldItem && p.getHeldItem()) ? p.getHeldItem().id : -1,
      };
      if (this._snapNext) { pkt.snap = 1; this._snapNext = false; }
      this.sendAll(pkt);
    }
    this.flushBlocks();
    const nowMs = performance.now();
    EntSync.tick(this);
    for (const [rid, e] of this.remotePlayers) {
      // connection timeout: no packet at all for 30 s (dead or alive)
      if (nowMs - (e.lastSeen || nowMs) > NET_TIMEOUT_MS) {
        this.removeRemotePlayer(rid, e.nameTag, true);
        continue;
      }
      if (e.dead) { if (e.deathTime < 1000) e.deathTime++; continue; }
      if (e.swingT2 > 0) e.swingT2--;
      this._sample(e, nowMs);
      // animation phase (same constant as local mobs), previous values kept
      // for the render-alpha interpolation
      e.walkAnimO = e.walkAnim;
      e.walkSpeedO = e.walkSpeed;
      e.walkAnim += (e.walkSpeed || 0) * 3.2;
    }
  }

  // teleports/respawn/dimension travel: receivers snap instead of gliding
  markTeleport() { this._snapNext = true; this.posT = 0; }

  shutdown() {
    if (this._closing) return;
    const badge = document.getElementById('mp-code-badge');
    if (badge) badge.style.display = 'none';
    if (this.mode !== null) { this.flushBlocks(); this.sendAll({ t: 'left', id: this.myId, name: this.myName }); }
    this._closing = true; // stop the WS reconnect loop — an explicit quit stays down
    clearInterval(this._announce);
    clearInterval(this._joinRetry);
    clearTimeout(this._wsReconnectT);
    try { this._disco && this._disco.close(); } catch (e) { }
    try { this.bc && this.bc.close(); } catch (e) { }
    try { this.dc && this.dc.close(); } catch (e) { }
    try { this.rtcPC && this.rtcPC.close(); } catch (e) { }
    if (this.ws) {
      const ws = this.ws;
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      // close AFTER the queued 'left' frame: close() performs the closing
      // handshake after already-buffered data (WHATWG WebSockets)
      try { ws.close(1000, 'quit'); } catch (e) { }
    }
    this.bc = this.dc = this.ws = this._disco = null;
    this.mode = null;
    this.peers.clear();
    this.remotePlayers.clear();
    this.renderList.length = 0;
    EntSync.reset();
  }
}

function applyRemoteBlock(obj) {
  // world not built yet (guest is still joining) → queue; drained after the
  // welcome rebuild (see startGame's mesh completion)
  if (!G.world) { G.pendingRemoteEdits = G.pendingRemoteEdits || []; G.pendingRemoteEdits.push(obj); return; }
  // blocks for OTHER dimensions: apply to the cached dimension world, or park
  // them in its edit list so nothing is lost when the player travels there
  if (obj.d !== G.dimension) {
    const k = obj.x + ',' + obj.y + ',' + obj.z;
    const dw = (typeof DIM_WORLDS !== 'undefined') && DIM_WORLDS.get(obj.d);
    if (dw) {
      // record first: setBlock() returns early for chunks that aren't loaded
      // in the cached world, which silently dropped the edit before
      dw.edits.set(k, [obj.id, obj.m || 0]);
      dw.setBlock(obj.x, obj.y, obj.z, obj.id, obj.m, { noEdit: true, noNet: true });
    } else {
      // parked list (O(1) append — the old concat copied the whole list per packet)
      G.dimEdits = G.dimEdits || {};
      (G.dimEdits[obj.d] = G.dimEdits[obj.d] || []).push([k, [obj.id, obj.m || 0]]);
    }
    return;
  }
  // record FIRST — the edits map is the source of truth for chunk generation
  // (ensureChunk applies it); setBlock then applies into the chunk right away
  // if it exists (heightmap, light, remesh). noEdit avoids double-recording.
  G.world.edits.set(obj.x + ',' + obj.y + ',' + obj.z, [obj.id, obj.m || 0]);
  G.world.setBlock(obj.x, obj.y, obj.z, obj.id, obj.m, { noEdit: true, noNet: true });
}

// tile entity change broadcast (placement, removal; container close goes
// through Net.releaseTE). A missing TE is sent as null = "removed".
function broadcastTE(key) {
  if (G.net && G.net.mode !== null) G.net._sendTE(key, false);
}
