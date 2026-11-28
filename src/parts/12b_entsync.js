// ============================================================================
// Part 12b: Entity replication — mobs, items, XP orbs, projectiles, vehicles
// ============================================================================
// Model (Minecraft's own: the server simulates every entity, clients render):
//  * Per dimension exactly ONE client is the entity AUTHORITY: the host when
//    the host is in that dimension, otherwise the lowest player id present.
//    Only the authority spawns, ticks AI/physics and resolves damage/pickups.
//  * Everybody else holds REPLICAS: members of G.entities with .replica and
//    .noAI, driven by 10 Hz snapshots ('ents'), interpolated per tick.
//  * Player actions on replicas become requests to the authority:
//      eatk   attack / damage            eset   state changed by interaction
//      espawn entity created locally     eown/epos  vehicle steered by a rider
//      (item drops, arrows, TNT, …)
//  * Effects on remote players travel back as p* messages:
//      phurt (mob hits, explosions, arrows, knockback)  pgive (item pickup)
//      pxp (XP orbs)  ptp (ender pearl)  pkill (kill credit)  ewin (dragon)
//  * Authority changes promote replicas (gain) or hand entities over
//    ('ehand', loss), so mobs survive a host travelling between dimensions.
// All inbound payloads are untrusted and validated (see Part 12).

const ENT_MSG_TYPES = new Set(['ents', 'eatk', 'eset', 'espawn', 'eown', 'epos', 'ehand', 'phurt', 'pgive', 'pxp', 'ptp', 'pkill', 'ewin']);
const ENT_SNAPSHOT_TICKS = 2;        // 10 Hz
const ENT_KEYFRAME_EVERY = 10;       // full extras (offers…) every ~1 s
const ENT_VIEW_RANGE = 96;           // blocks around a recipient
const ENT_REPLICA_TIMEOUT_MS = 1500;
const ENT_SPAWN_RATE = 100;          // espawn requests / s / player
const ENT_REACH = 16;                // max distance attacker ↔ target for eatk
const ENT_SET_FIELDS = {
  inLove: 'num', sheared: 'bool', saddled: 'bool', breedAge: 'num', woolColor: 'str', angerTime: 'num',
  offers: 'arr', tradingXp: 'num', villagerLevel: 'num', profession: 'str', customName: 'str', noDespawn: 'bool',
};

function entDefFor(type) {
  if (type === 'crystal') return { w: 1, h: 2, health: 1, xp: 0 };
  if (type === 'player_remote') return null; // avatars are never entities
  return Object.prototype.hasOwnProperty.call(MOB_DEFS, type) ? MOB_DEFS[type] : null;
}

// the players an entity can interact with: the local player plus — on the
// entity authority — proxies of the remote players in this dimension
function worldPlayers() {
  const out = [];
  if (G.player) out.push(G.player);
  if (G.net && G.net.mode !== null && EntSync.isAuthority()) for (const pr of EntSync.proxies()) if (!pr.dead) out.push(pr);
  return out;
}
function nearestPlayer(e) {
  if (!G.net || G.net.mode === null || !EntSync.authority) return G.player;
  let best = null, bd = Infinity;
  const consider = (q) => {
    if (!q || q.dead) return;
    const d = (q.x - e.x) ** 2 + (q.y - e.y) ** 2 + (q.z - e.z) ** 2;
    if (d < bd) { bd = d; best = q; }
  };
  consider(G.player);
  for (const pr of EntSync.proxies()) consider(pr);
  return best || G.player;
}

// a remote player as seen by entity code on the authority: same surface the
// AI uses on G.player (position, size, held item, game mode, damage,
// knockback via vx/vy/vz, addItem, addXP); effects are queued and delivered
class RemotePlayerProxy {
  constructor(net, id) {
    this.net = net; this.id = id;
    this.isPlayer = true; this.isProxy = true;
    this.w = .6; this.h = 1.8; this.eye = 1.62;
    this.onGround = true; this.sprinting = false; this.effects = {};
    this.vx = 0; this.vy = 0; this.vz = 0;
    this._dmg = 0; this._cause = null;
  }
  get av() { return this.net.remotePlayers.get(this.id); }
  get x() { const a = this.av; return a ? a.x : 0; }
  get y() { const a = this.av; return a ? a.y : -1000; }
  get z() { const a = this.av; return a ? a.z : 0; }
  get dead() { const a = this.av; return !a || !a.hasPos || !!a.dead; }
  get gameMode() { const a = this.av; return (a && a.gm) || 'survival'; }
  getHeldItem() { const a = this.av; return a && a.hi >= 0 && ITEMS[a.hi] ? { id: a.hi, count: 1 } : null; }
  damage(amount, cause) {
    if (!(amount > 0) || this.gameMode === 'creative' || this.gameMode === 'spectator') return;
    this._dmg += amount; this._cause = cause || this._cause;
  }
  addItem(id, count, dur, ench) { EntSync.send(this.net, { t: 'pgive', id, count, dur, ench, _to: this.id }); return 0; }
  addXP(v) { EntSync.send(this.net, { t: 'pxp', v, _to: this.id }); }
  teleport(x, y, z, dmg) { EntSync.send(this.net, { t: 'ptp', x, y, z, dmg, _to: this.id }); }
  onKill(hostile) { EntSync.send(this.net, { t: 'pkill', h: hostile ? 1 : 0, _to: this.id }); }
  flush() {
    if (this._dmg > 0 || this.vx || this.vy || this.vz) {
      const r = (v) => Math.round(Math.max(-3, Math.min(3, v)) * 1000) / 1000;
      EntSync.send(this.net, { t: 'phurt', a: Math.min(1000, this._dmg), c: netText(String(this._cause || ''), 40), kb: [r(this.vx), r(this.vy), r(this.vz)], _to: this.id });
    }
    this._dmg = 0; this._cause = null; this.vx = this.vy = this.vz = 0;
  }
}

const EntSync = {
  authority: true,   // last computed: am I the entity authority of my dimension?
  _authId: null,
  _dim: 0,
  _proxies: new Map(),   // playerId -> RemotePlayerProxy
  _proxyList: [],
  replicas: new Map(),   // nid -> replica entity
  byNid: new Map(),      // nid -> real entity (authority)
  _sentLast: new Set(),
  _snapT: 0, _kf: 0, _nidSeq: 0,
  _owned: new Set(),     // replicas this client steers (vehicles)
  _spawnBudget: new Map(),
  _first: true,

  reset() {
    this.authority = true; this._authId = null; this._dim = 0; this._first = true;
    this._proxies.clear(); this._proxyList = [];
    this.replicas.clear(); this.byNid.clear(); this._sentLast = new Set(); this._owned.clear();
    this._spawnBudget.clear();
  },
  send(net, obj) { if (net && net.mode !== null) net.sendAll(obj); },
  nidOf(e) { if (!e.nid) e.nid = (G.net ? G.net.myId : 'l') + '.' + (++this._nidSeq).toString(36); return e.nid; },

  // ---------- authority election (identical rule on every client) ----------
  inDim(net, id, dim) {
    if (id === net.myId) return (G.dimension | 0) === dim && !!G.player && G.state !== 'title' && G.state !== 'loading';
    const a = net.remotePlayers.get(id);
    return !!a && a.hasPos && (a.dim | 0) === dim;
  },
  authorityId(net, dim = G.dimension | 0) {
    if (!net || net.mode === null) return net ? net.myId : null;
    const hostId = net.isHostOrSingle ? net.myId : net.hostId;
    if (hostId && this.inDim(net, hostId, dim)) return hostId;
    // a guest that doesn't know where the host is yet never claims authority
    if (!net.isHostOrSingle) { const h = net.remotePlayers.get(net.hostId); if (!h || !h.hasPos) return null; }
    let best = this.inDim(net, net.myId, dim) ? net.myId : null;
    for (const [id] of net.remotePlayers) if (this.inDim(net, id, dim) && (best === null || id < best)) best = id;
    return best;
  },
  isAuthority(dim) {
    const net = G.net;
    if (!net || net.mode === null) return true;
    // a guest is never authority before the first election ran
    if (this._first && !net.isHostOrSingle) return false;
    if (dim === undefined || dim === (G.dimension | 0)) return this.authority;
    return this.authorityId(net, dim) === net.myId;
  },
  proxies() { return this._proxyList; },
  proxyFor(net, id) {
    let pr = this._proxies.get(id);
    if (!pr) { pr = new RemotePlayerProxy(net, id); this._proxies.set(id, pr); }
    return pr;
  },
  onPlayerRemoved(net, id) {
    this._proxies.delete(id);
    this._proxyList = this._proxyList.filter((p) => p.id !== id);
    for (const e of G.entities) if (e.netOwner === id) e.netOwner = null;
  },

  // ---------- per tick ----------
  tick(net) {
    if (!G.world || !G.player || G.state === 'title' || G.state === 'loading') return;
    const dim = G.dimension | 0;
    if (dim !== this._dim) {
      // dimension travel cleared G.entities — forget replicas of the old world
      this._dim = dim; this.replicas.clear(); this.byNid.clear(); this._sentLast = new Set(); this._owned.clear();
    }
    const authId = this.authorityId(net, dim);
    const am = authId === net.myId;
    if (this._first) {
      // first decision of this session: a joining guest DISCARDS whatever
      // entities its local (pre-join) world had — the authority's are the truth
      if (!am && authId) { this.handOff(net, authId, true); this._first = false; }
      else if (am) this._first = false;
    } else if (am && !this.authority) this.promoteReplicas();
    else if (!am && this.authority && authId) this.handOff(net, authId, false);
    this.authority = am; this._authId = authId;

    // proxies of remote players sharing this dimension
    this._proxyList = [];
    if (am) for (const [id, a] of net.remotePlayers) if (a.hasPos && (a.dim | 0) === dim) this._proxyList.push(this.proxyFor(net, id));

    if (am) {
      for (const pr of this._proxyList) pr.flush();
      if (++this._snapT >= ENT_SNAPSHOT_TICKS) { this._snapT = 0; this.sendSnapshot(net, dim); }
    } else {
      if (authId) this.forwardLocalEntities(net, authId);
      this.tickReplicas();
      this.tickOwned(net, authId);
    }
    for (const [k, b] of this._spawnBudget) if (performance.now() - b.t > 1000) this._spawnBudget.delete(k);
  },

  // ---------- authority: snapshots ----------
  extrasOf(e, full) {
    const ex = {};
    if (e.itemStack) ex.it = e.itemStack;
    if (e.type === 'xp') ex.v = e.value | 0;
    if (e.blockId) ex.b = e.blockId;
    if (e.fuse !== undefined && e.fuse >= 0) ex.fu = e.fuse;
    if (e.woolColor) ex.wc = e.woolColor;
    if (e.breedAge) ex.ba = Math.round(e.breedAge / 100) * 100;
    if (e.profession) ex.pr = e.profession;
    if (e.villagerLevel) ex.vl = e.villagerLevel;
    if (e.tradingXp) ex.tx = e.tradingXp;
    if (e.customName) ex.nm = e.customName;
    if (e.def && (e.def.dragon || e.def.wither)) ex.mh = e.maxHealth;
    if (e.netOwner) ex.ow = e.netOwner;
    const key = JSON.stringify(ex);
    if (full && e.offers) ex.of = e.offers;
    return { ex, key };
  },
  sendSnapshot(net, dim) {
    const recips = this._proxyList;
    this.byNid.clear();
    if (!recips.length) { this._sentLast = new Set(); return; }
    const kf = (++this._kf % ENT_KEYFRAME_EVERY) === 0;
    const r2 = (v) => Math.round(v * 100) / 100;
    const a = [], now = new Set();
    const R2 = ENT_VIEW_RANGE * ENT_VIEW_RANGE;
    for (const e of G.entities) {
      if (e.replica || e.isRemotePlayer || !entDefFor(e.type)) continue;
      let near = false;
      for (const q of recips) { const dx = q.x - e.x, dz = q.z - e.z; if (dx * dx + dz * dz < R2) { near = true; break; } }
      if (!near) continue;
      const nid = this.nidOf(e);
      this.byNid.set(nid, e);
      now.add(nid);
      const isNew = !this._sentLast.has(nid);
      const { ex, key } = this.extrasOf(e, kf || isNew);
      const send = kf || isNew || key !== e._netExKey;
      e._netExKey = key;
      const flags = (e.dead ? 1 : 0) | (e.hurtTime > 0 ? 2 : 0) | (e.inGround ? 4 : 0) | (e.sheared ? 8 : 0) |
        (e.saddled ? 16 : 0) | (e.onFire > 0 || e.burnTime > 0 ? 32 : 0) | (e.inLove > 0 ? 64 : 0);
      a.push([nid, e.type, r2(e.x), r2(e.y), r2(e.z), r2(e.yaw || 0), r2(e.pitch || 0), flags, Math.round((e.health || 0) * 10) / 10, send ? ex : 0]);
    }
    const g = [];
    for (const n of this._sentLast) if (!now.has(n)) g.push(n);
    this._sentLast = now;
    if (a.length || g.length) net.sendAll({ t: 'ents', dim, a, g });
  },

  // ---------- full entity state (spawn requests / hand-over) ----------
  stateOf(e, net) {
    const s = {
      t: e.type, x: e.x, y: e.y, z: e.z, vx: e.vx || 0, vy: e.vy || 0, vz: e.vz || 0,
      yaw: e.yaw || 0, pitch: e.pitch || 0, hp: e.health, age: e.age | 0, pd: e.pickupDelay | 0,
      fu: e.fuse === undefined ? -1 : e.fuse, ig: e.inGround ? 1 : 0, n: e.nid || undefined,
    };
    if (e.itemStack) s.it = e.itemStack;
    if (e.type === 'xp') s.v = e.value | 0;
    if (e.blockId) s.b = e.blockId;
    if (e.crystalHeal) s.ch = 1;
    if (e.netOwner) s.no = e.netOwner;
    for (const k of Object.keys(ENT_SET_FIELDS)) if (e[k] !== undefined && e[k] !== null) s[k] = e[k];
    if (e.owner) {
      s.ow = e.owner === G.player ? net.myId : e.owner.isProxy ? e.owner.id : e.owner.nid ? 'n:' + e.owner.nid : undefined;
    }
    return s;
  },
  // validated construction from an untrusted state; returns the entity or null
  fromState(s, net, nearId) {
    if (!s || typeof s !== 'object' || typeof s.t !== 'string') return null;
    const def = entDefFor(s.t);
    if (!def) return null;
    if (!netNum(s.x, -NET_MAX_COORD, NET_MAX_COORD) || !netNum(s.y, -256, 1024) || !netNum(s.z, -NET_MAX_COORD, NET_MAX_COORD)) return null;
    if (nearId) { // a request may only create entities close to the requester
      const a = net.remotePlayers.get(nearId);
      if (!a || !a.hasPos || Math.hypot(a.x - s.x, a.z - s.z) > 64) return null;
    }
    const clampV = (v) => (netNum(v, -100, 100) ? v : 0);
    const opts = {};
    if (s.t === 'item') { const st = netSanitizeStack(s.it); if (!st) return null; opts.itemStack = st; }
    if (s.t === 'xp') { if (!netInt(s.v, 1, 2000)) return null; opts.value = s.v; }
    const e = new Entity(s.t, s.x, s.y, s.z, def, opts);
    e.vx = clampV(s.vx); e.vy = clampV(s.vy); e.vz = clampV(s.vz);
    e.yaw = netNum(s.yaw, -1e4, 1e4) ? s.yaw : 0;
    e.pitch = netNum(s.pitch, -10, 10) ? s.pitch : 0;
    if (netNum(s.hp, 0.01, 10000)) e.health = Math.min(s.hp, e.maxHealth || s.hp);
    if (netInt(s.age, 0, 1e7)) e.age = s.age;
    if (netInt(s.pd, 0, 32767)) e.pickupDelay = s.pd;
    if (netInt(s.fu, -1, 1000)) e.fuse = s.fu;
    if (s.ig) e.inGround = true;
    if (s.t === 'falling' || s.t === 'tnt') { if (netInt(s.b, 0, BLOCKS.length - 1) && BLOCKS[s.b]) e.blockId = s.b; else if (s.t === 'falling') return null; }
    if (s.t === 'crystal') { e.hittable = true; if (s.ch) e.crystalHeal = true; }
    this.applyFields(e, s);
    if (typeof s.no === 'string' && net.remotePlayers.has(s.no)) e.netOwner = s.no;
    if (typeof s.ow === 'string') {
      if (s.ow === net.myId) e.owner = G.player;
      else if (s.ow.startsWith('n:')) e.owner = G.entities.find((o) => o.nid === s.ow.slice(2)) || null;
      else if (net.remotePlayers.has(s.ow)) e.owner = this.proxyFor(net, s.ow);
    }
    if (typeof s.n === 'string' && s.n.length <= 48) e.nid = s.n;
    G.entities.push(e);
    return e;
  },
  applyFields(e, f) {
    for (const k of Object.keys(ENT_SET_FIELDS)) {
      if (!(k in f)) continue;
      const v = f[k], kind = ENT_SET_FIELDS[k];
      if (kind === 'num' && netNum(v, -1e7, 1e7)) e[k] = v;
      else if (kind === 'bool') e[k] = !!v;
      else if (kind === 'str' && typeof v === 'string') e[k] = netText(v, 32);
      else if (kind === 'arr' && Array.isArray(v)) e[k] = netSanitizeDeep(v.slice(0, 32));
    }
  },

  // ---------- non-authority: everything created locally goes to the authority ----------
  forwardLocalEntities(net, authId) {
    for (let i = G.entities.length - 1; i >= 0; i--) {
      const e = G.entities[i];
      if (e.replica || e.isRemotePlayer) continue;
      if (!e.dead && entDefFor(e.type)) net.sendAll({ t: 'espawn', s: this.stateOf(e, net), _to: authId });
      G.entities.splice(i, 1);
    }
  },

  // ---------- authority change ----------
  promoteReplicas() {
    for (const [, r] of this.replicas) {
      delete r.replica; delete r.damage; r.noAI = false; r.netOwnedByMe = false;
      if (!G.entities.includes(r) && !r.dead) G.entities.push(r);
    }
    this.replicas.clear(); this._owned.clear();
  },
  handOff(net, authId, discard) {
    const states = [];
    for (let i = G.entities.length - 1; i >= 0; i--) {
      const e = G.entities[i];
      if (e.replica || e.isRemotePlayer) continue;
      if (!discard && !e.dead && entDefFor(e.type)) {
        this.nidOf(e);
        const s = this.stateOf(e, net);
        // the vehicle we sit in stays under our control
        if (G.player && G.player.riding === e) { s.no = net.myId; this.makeReplica(e); e.netOwnedByMe = true; e.noAI = false; this._owned.add(e); this.replicas.set(e.nid, e); states.push(s); continue; }
        states.push(s);
      }
      G.entities.splice(i, 1);
    }
    if (states.length) for (let i = 0; i < states.length; i += 200) net.sendAll({ t: 'ehand', dim: G.dimension | 0, s: states.slice(i, i + 200), _to: authId });
    this.byNid.clear(); this._sentLast = new Set();
  },
  makeReplica(e) {
    e.replica = true; e.noAI = true;
    e.damage = function (amount, attacker, cause) { EntSync.replicaHit(this, amount, attacker, cause); };
    e.setVelocityFromKnockback = function () { };
    e.snapT = 0; e.hasSnap = false;
  },

  // ---------- replicas ----------
  replicaHit(e, amount, attacker, cause) {
    if (e.dead || e.type === 'item' || e.type === 'xp' || !(amount > 0)) return;
    e.hurtTime = 10;
    SFX.playHit();
    if (G.net && this._authId) G.net.sendAll({ t: 'eatk', n: e.nid, a: Math.min(1000, amount), c: cause ? netText(String(cause), 40) : '', by: attacker === G.player ? 1 : 0, _to: this._authId });
  },
  applyRecord(rec, now) {
    if (!Array.isArray(rec) || rec.length < 9) return;
    const [n, type, x, y, z, yaw, pitch, flags, hp, ex] = rec;
    if (typeof n !== 'string' || n.length > 48 || !entDefFor(type)) return;
    if (!netNum(x, -NET_MAX_COORD, NET_MAX_COORD) || !netNum(y, -1024, 4096) || !netNum(z, -NET_MAX_COORD, NET_MAX_COORD) || !netInt(flags, 0, 1023)) return;
    let r = this.replicas.get(n);
    if (r && r.type !== type) { this.removeReplica(n); r = null; }
    if (!r) {
      const opts = {};
      if (type === 'item') opts.itemStack = (ex && netSanitizeStack(ex.it)) || { id: 0, count: 1 };
      r = new Entity(type, x, y, z, entDefFor(type), opts);
      r.nid = n;
      this.makeReplica(r);
      if (type === 'crystal') r.hittable = true;
      this.replicas.set(n, r);
      G.entities.push(r);
    } else if (!G.entities.includes(r) && !(flags & 1)) G.entities.push(r);
    r.lastSnap = now;
    if (ex && typeof ex === 'object') {
      if (ex.it) { const st = netSanitizeStack(ex.it); if (st) r.itemStack = st; }
      if (netInt(ex.v, 1, 2000)) r.value = ex.v;
      if (netInt(ex.b, 0, BLOCKS.length - 1) && BLOCKS[ex.b]) r.blockId = ex.b;
      r.fuse = netInt(ex.fu, -1, 1000) ? ex.fu : -1;
      if (typeof ex.wc === 'string') r.woolColor = netText(ex.wc, 24);
      r.breedAge = netNum(ex.ba, -1e6, 1e6) ? ex.ba : 0;
      if (typeof ex.pr === 'string') r.profession = netText(ex.pr, 24);
      if (netInt(ex.vl, 0, 10)) r.villagerLevel = ex.vl;
      if (netNum(ex.tx, 0, 1e7)) r.tradingXp = ex.tx;
      if (typeof ex.nm === 'string') r.customName = netText(ex.nm, 32);
      if (netNum(ex.mh, 1, 10000)) r.maxHealth = ex.mh;
      if (Array.isArray(ex.of)) r.offers = netSanitizeDeep(ex.of.slice(0, 32));
      r.netOwner = typeof ex.ow === 'string' ? ex.ow : null;
    }
    if (r.netOwnedByMe) return; // we steer it — our own simulation is the truth
    const wasDead = r.dead;
    r.dead = !!(flags & 1);
    if (r.dead && !wasDead) r.deathTime = 0;
    if ((flags & 2) && !r._snapHurt) {
      r.hurtTime = 10;
      if (G.player && Math.hypot(G.player.x - x, G.player.z - z) < 16) SFX.playHit();
    }
    r._snapHurt = !!(flags & 2);
    r.inGround = !!(flags & 4);
    r.sheared = !!(flags & 8);
    r.saddled = !!(flags & 16);
    r.inLove = (flags & 64) ? Math.max(1, r.inLove || 600) : 0;
    if (netNum(hp, -1, 100000)) r.health = hp;
    if (netNum(pitch, -10, 10)) r.pitch = pitch;
    const ty = netNum(yaw, -1e4, 1e4) ? yaw : r.yaw;
    // MC-style snapshot interpolation (same scheme as player avatars)
    const jump = r.hasSnap ? Math.hypot(x - r.tx, y - r.ty, z - r.tz) : Infinity;
    if (!r.hasSnap || jump > 8) {
      r.x = r.sx = r.tx = x; r.y = r.sy = r.ty = y; r.z = r.sz = r.tz = z;
      r.px = x; r.py = y; r.pz = z;
      r.syaw = r.tyaw = r.yaw = ty; r.gap = 100; r.snapT = now; r.hasSnap = true;
    } else {
      r.gap = Math.min(1000, Math.max(50, now - r.snapT));
      this.sample(r, now);
      r.sx = r.x; r.sy = r.y; r.sz = r.z; r.syaw = r.yaw;
      r.tx = x; r.ty = y; r.tz = z; r.tyaw = ty; r.snapT = now;
    }
  },
  sample(r, now) {
    if (!r.hasSnap) return;
    const a = Math.min(1, Math.max(0, (now - r.snapT) / (r.gap || 100)));
    r.x = r.sx + (r.tx - r.sx) * a; r.y = r.sy + (r.ty - r.sy) * a; r.z = r.sz + (r.tz - r.sz) * a;
    let d = r.tyaw - r.syaw;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    r.yaw = r.syaw + d * a;
  },
  removeReplica(n) {
    const r = this.replicas.get(n);
    if (!r) return;
    this.replicas.delete(n); this._owned.delete(r);
    const i = G.entities.indexOf(r);
    if (i >= 0) G.entities.splice(i, 1);
    if (G.player && G.player.riding === r) G.player.riding = null;
  },
  tickReplicas() {
    const now = performance.now();
    const lp = G.player;
    for (const [n, r] of this.replicas) {
      if (r.netOwnedByMe) continue;
      if (now - (r.lastSnap || now) > ENT_REPLICA_TIMEOUT_MS) { this.removeReplica(n); continue; }
      const ox = r.x, oy = r.y, oz = r.z;
      this.sample(r, now);
      // per-tick motion drives the leg animation and projectile orientation
      r.vx = r.x - ox; r.vy = r.y - oy; r.vz = r.z - oz;
      r.yawO = r.yaw;
      r.walkAnimO = r.walkAnim; r.walkSpeedO = r.walkSpeed;
      r.walkSpeed = Math.hypot(r.vx, r.vz);
      r.walkAnim += r.walkSpeed * 3.2;
      if (r.hurtTime > 0) r.hurtTime--;
      if (r.dead) r.deathTime = (r.deathTime || 0) + 1;
      // ambient sounds + hearts + boss bar happen on the viewer's client
      const d = r.def;
      if (lp && d) {
        const dist = Math.hypot(lp.x - r.x, lp.y - r.y, lp.z - r.z);
        if (d.sound && --r.soundCD <= 0) { r.soundCD = randInt(150, 500); if (dist < 18) SFX.playMobSound(d.sound); }
        if (r.inLove > 0 && r.age % 10 === 0 && dist < 32) spawnHeartParticles(r.x, r.y + r.h, r.z);
        if ((d.dragon || d.wither) && dist < 160) UI.updateBossBar(d.dragon ? 'Ender Dragon' : 'Wither', Math.max(0, r.health) / (r.maxHealth || d.health || 1));
      }
    }
  },
  tickOwned(net, authId) {
    const rid = G.player && G.player.riding;
    if (rid && rid.replica && !rid.netOwnedByMe && authId) {
      rid.netOwnedByMe = true; rid.noAI = false; this._owned.add(rid);
      net.sendAll({ t: 'eown', n: rid.nid, on: 1, _to: authId });
    }
    for (const r of [...this._owned]) {
      if (!G.player || G.player.riding !== r || r.dead) {
        r.netOwnedByMe = false; r.noAI = true; r.hasSnap = false; this._owned.delete(r);
        if (authId) net.sendAll({ t: 'eown', n: r.nid, on: 0, s: this.stateOf(r, net), _to: authId });
      } else if (authId) {
        const q = (v) => Math.round(v * 1000) / 1000;
        net.sendAll({ t: 'epos', n: r.nid, x: q(r.x), y: q(r.y), z: q(r.z), yaw: q(r.yaw || 0), vx: q(r.vx || 0), vy: q(r.vy || 0), vz: q(r.vz || 0), _to: authId });
      }
    }
  },

  // ---------- inbound ----------
  findReal(n) {
    if (typeof n !== 'string') return null;
    return this.byNid.get(n) || G.entities.find((e) => e.nid === n && !e.replica) || null;
  },
  senderInMyDim(net, id) {
    const a = net.remotePlayers.get(id);
    return !!a && a.hasPos && (a.dim | 0) === (G.dimension | 0);
  },
  spawnAllowed(id) {
    const now = performance.now();
    let b = this._spawnBudget.get(id);
    if (!b || now - b.t > 1000) { b = { t: now, n: 0 }; this._spawnBudget.set(id, b); }
    return ++b.n <= ENT_SPAWN_RATE;
  },
  sendFields(net, e, keys) {
    const f = {};
    for (const k of keys) if (k in ENT_SET_FIELDS && e[k] !== undefined) f[k] = e[k];
    if (this._authId && e.nid) net.sendAll({ t: 'eset', n: e.nid, f, _to: this._authId });
  },
  snapFields(e) { const s = {}; for (const k of Object.keys(ENT_SET_FIELDS)) s[k] = JSON.stringify(e[k]); return s; },
  sendChanged(net, e, before) {
    const changed = [];
    for (const k of Object.keys(ENT_SET_FIELDS)) if (JSON.stringify(e[k]) !== before[k]) changed.push(k);
    if (changed.length) this.sendFields(net, e, changed);
  },

  onMessage(net, obj) {
    const from = typeof obj._from === 'string' ? obj._from : null;
    if (!from) return;
    const dim = G.dimension | 0;
    if (!G.world || !G.player) return;
    switch (obj.t) {
      // ----- authority → viewers -----
      case 'ents': {
        if (this.authority || obj.dim !== dim || from !== this._authId) return;
        if (!Array.isArray(obj.a) || obj.a.length > 2048) return;
        const now = performance.now();
        for (const rec of obj.a) this.applyRecord(rec, now);
        if (Array.isArray(obj.g)) for (const n of obj.g.slice(0, 4096)) if (typeof n === 'string') { const r = this.replicas.get(n); if (r && !r.netOwnedByMe) this.removeReplica(n); }
        return;
      }
      case 'phurt': {
        if (from !== this._authId || !netNum(obj.a, 0, 1000)) return;
        const p = G.player;
        if (p.dead) return;
        if (obj.a > 0) p.damage(obj.a, netText(obj.c, 40) || 'mob');
        const kb = Array.isArray(obj.kb) ? obj.kb : [];
        const k = (i) => (netNum(kb[i], -3, 3) ? kb[i] : 0);
        if (k(0) || k(2)) { p.vx = p.vx / 2 + k(0); p.vz = p.vz / 2 + k(2); }
        if (k(1) && p.onGround) p.vy = Math.min(.4, p.vy / 2 + k(1));
        else if (k(1) > 0) p.vy = Math.max(p.vy, k(1));
        return;
      }
      case 'pgive': {
        if (from !== this._authId) return;
        const st = netSanitizeStack({ id: obj.id, count: obj.count, dur: obj.dur, ench: obj.ench });
        if (!st) return;
        const p = G.player;
        const left = p.addItem(st.id, st.count, st.dur, st.ench);
        if (left > 0) { const e = dropItem(p.x, p.y + 1, p.z, ITEMS[st.id].key, left, st.dur, st.ench); if (e) e.pickupDelay = 40; } // full → back to the world
        SFX.playPop();
        UI.refreshHotbar && UI.refreshHotbar();
        return;
      }
      case 'pxp': {
        if (from !== this._authId || !netInt(obj.v, 1, 2000)) return;
        G.player.addXP(obj.v); SFX.playXPOrb();
        return;
      }
      case 'ptp': {
        if (from !== this._authId || !netNum(obj.x, -NET_MAX_COORD, NET_MAX_COORD) || !netNum(obj.y, -64, 512) || !netNum(obj.z, -NET_MAX_COORD, NET_MAX_COORD)) return;
        if (Math.hypot(obj.x - G.player.x, obj.z - G.player.z) > 256) return; // a pearl can't fly that far
        TeleportPlayer(obj.x, obj.y, obj.z);
        if (netNum(obj.dmg, 0, 20) && obj.dmg > 0) G.player.damage(obj.dmg, 'pearl');
        return;
      }
      case 'pkill': {
        if (from !== this._authId) return;
        G.stats.kills++; Advancements.onKill(!!obj.h);
        return;
      }
      case 'ewin': {
        if (from !== this._authId || obj.dim !== dim || dim !== 2) return;
        WinDragonFight();
        return;
      }
      // ----- viewers → authority -----
      case 'eatk': {
        if (!this.authority || !this.senderInMyDim(net, from) || !netNum(obj.a, 0.01, 1000)) return;
        const e = this.findReal(obj.n);
        if (!e || e.dead) return;
        const a = net.remotePlayers.get(from);
        if (Math.hypot(a.x - e.x, a.y - e.y, a.z - e.z) > ENT_REACH) return;
        e.damage(obj.a, obj.by ? this.proxyFor(net, from) : null, netText(obj.c, 40) || undefined);
        return;
      }
      case 'eset': {
        if (!this.authority || !this.senderInMyDim(net, from) || !obj.f || typeof obj.f !== 'object') return;
        const e = this.findReal(obj.n);
        if (!e) return;
        const a = net.remotePlayers.get(from);
        if (Math.hypot(a.x - e.x, a.z - e.z) > ENT_REACH) return;
        this.applyFields(e, obj.f);
        if (obj.f.inLove > 0) spawnHeartParticles(e.x, e.y + e.h, e.z);
        return;
      }
      case 'espawn': {
        if (!this.authority || !this.senderInMyDim(net, from) || !this.spawnAllowed(from)) return;
        const s = obj.s;
        if (!s || typeof s !== 'object') return;
        if (s.t === 'falling' && G.entities.some((o) => o.type === 'falling' && !o.dead && Math.floor(o.x) === Math.floor(s.x) && Math.floor(o.z) === Math.floor(s.z) && Math.abs(o.y - s.y) < 2)) return;
        delete s.n; // the authority assigns ids
        this.fromState(s, net, from);
        return;
      }
      case 'ehand': {
        if (!this.authority || obj.dim !== dim || !Array.isArray(obj.s)) return;
        for (const s of obj.s.slice(0, 500)) {
          if (s && typeof s.n === 'string' && this.findReal(s.n)) continue; // already have it
          this.fromState(s, net, null);
        }
        return;
      }
      case 'eown': {
        if (!this.authority || !this.senderInMyDim(net, from)) return;
        const e = this.findReal(obj.n);
        if (!e || !e.def || !(e.def.ridable || e.type === 'pig')) return;
        if (obj.on) {
          if (e.netOwner && e.netOwner !== from && net.remotePlayers.has(e.netOwner)) return; // someone else steers it
          if (G.player.riding === e) return; // the authority itself sits in it
          e.netOwner = from;
        } else if (e.netOwner === from) {
          e.netOwner = null;
          const s = obj.s;
          if (s && netNum(s.x, -NET_MAX_COORD, NET_MAX_COORD) && netNum(s.y, -256, 1024) && netNum(s.z, -NET_MAX_COORD, NET_MAX_COORD)) { e.x = s.x; e.y = s.y; e.z = s.z; }
        }
        return;
      }
      case 'epos': {
        if (!this.authority) return;
        const e = this.findReal(obj.n);
        if (!e || e.netOwner !== from) return;
        if (!netNum(obj.x, -NET_MAX_COORD, NET_MAX_COORD) || !netNum(obj.y, -256, 1024) || !netNum(obj.z, -NET_MAX_COORD, NET_MAX_COORD)) return;
        if (Math.hypot(obj.x - e.x, obj.z - e.z) > 20) return; // no teleporting vehicles
        e.x = obj.x; e.y = obj.y; e.z = obj.z;
        if (netNum(obj.yaw, -1e4, 1e4)) e.yaw = obj.yaw;
        for (const k of ['vx', 'vy', 'vz']) if (netNum(obj[k], -10, 10)) e[k] = obj[k];
        return;
      }
    }
  },
};

// player actions on replicas: the local logic runs as usual (sounds, item
// consumption, UI), then the resulting entity state change is sent to the
// authority. Installed from boot() once Part 14 has defined these functions.
function installEntitySync() {
  if (installEntitySync._done) return;
  installEntitySync._done = true;
  const origAttack = attackClick;
  attackClick = function () {
    const e = G.player && G.player.targetEntity;
    const before = e && e.replica ? EntSync.snapFields(e) : null;
    const r = origAttack.apply(this, arguments);
    if (before && G.net) EntSync.sendChanged(G.net, e, before);
    return r;
  };
  const origInteract = Player.prototype.tryInteractEntity;
  Player.prototype.tryInteractEntity = function () {
    const e = this.targetEntity;
    const before = e && e.replica ? EntSync.snapFields(e) : null;
    const r = origInteract.apply(this, arguments);
    if (before && G.net) EntSync.sendChanged(G.net, e, before);
    return r;
  };
}
