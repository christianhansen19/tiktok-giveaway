import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomInt } from 'node:crypto';
import { TikTokLiveConnection, WebcastEvent, ControlEvent } from 'tiktok-live-connector';
import { DEFAULT_RATES, applicable, cleanRates, fmtDuration, reduce as subReduce, secondsFor } from './subathon.js';
import { startTwitch } from './twitch.js';
import { aggregate, bonusStatus, ENDINGS, pickEnding, buildQueue, DEFAULT_BONUS, draw, findViewers, giftEntries, giftMult, giftToEvent, rewards } from './logic.js';

const TIKTOK_USERNAME = process.env.TIKTOK_USERNAME; // streamer's @handle, no "@"
const ADMIN_TOKEN = process.env.ADMIN_TOKEN; // required for admin endpoints
const PORT = Number(process.env.PORT ?? 3000);
const DATA_DIR = process.env.DATA_DIR ?? './data';
const ALLOW_ORIGIN = process.env.ALLOW_ORIGIN ?? '*'; // set to your GitHub Pages origin
const TWITCH_CHANNEL = process.env.TWITCH_CHANNEL; // e.g. oliviatheogtt (subathon timer only)
const EXCLUDED = new Set((process.env.EXCLUDED_USER_IDS ?? '').split(',').filter(Boolean));

if (!ADMIN_TOKEN) {
  console.error('Set ADMIN_TOKEN so only you can start/stop/draw.');
  process.exit(1);
}

fs.mkdirSync(DATA_DIR, { recursive: true });
const LOG = path.join(DATA_DIR, 'events.jsonl'); // append-only source of truth

// ---- state: rebuilt from the log on boot, so restarts lose nothing ----
let events = [];
if (fs.existsSync(LOG)) {
  // A crash mid-write can leave one partial line: skip it instead of refusing to boot.
  for (const [n, line] of fs.readFileSync(LOG, 'utf8').split('\n').entries()) {
    if (!line) continue;
    try { events.push(JSON.parse(line)); } catch { console.error(`Skipping unreadable log line ${n + 1}`); }
  }
}
const seen = new Set(events.map((e) => e.msgId).filter(Boolean));

function append(e) {
  events.push(e);
  fs.appendFileSync(LOG, JSON.stringify(e) + '\n');
}

// Everything derived from the log, recomputed only when the log has grown (the board is
// asked for by every visitor every few seconds, so this keeps it cheap with thousands of gifts).
let cache = { len: -1 };
function derived() {
  if (cache.len === events.length) return cache;
  let startIdx = -1, drawIdx = -1, active = false, result = null, winners = [];
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (e.type === 'start') { startIdx = i; drawIdx = -1; active = true; result = null; winners = []; }
    else if (e.type === 'stop') active = false;
    else if (e.type === 'resume' && startIdx !== -1) active = true; // keep counting, no reset
    else if (e.type === 'draw') { result = e; drawIdx = i; winners.push(e.userId); }
    else if (e.type === 'undraw') { result = null; drawIdx = -1; winners = []; } // winner removed: back to "no winner yet"
  }
  const rows = aggregate(startIdx === -1 ? [] : events.slice(startIdx), EXCLUDED, startIdx);
  cache = { len: events.length, startIdx, drawIdx, active, result, rows, winners };
  return cache;
}
const currentState = () => derived();

// ---- Double entries: LIVE Fest gifts + daily bonus time ----
// Settings are stored in the log (latest 'bonus_settings' event wins), defaults otherwise.
function bonusSettings() {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type === 'bonus_settings') return { festDouble: e.festDouble !== false, daily: { ...DEFAULT_BONUS.daily, ...e.daily } };
  }
  return DEFAULT_BONUS;
}
let bonusCache = { key: '' };
function bonusNow(ts = Date.now()) {
  const settings = bonusSettings();
  const key = `${Math.floor(ts / 60000)}|${JSON.stringify(settings)}`;
  if (bonusCache.key !== key) bonusCache = { key, status: bonusStatus(ts, settings), settings };
  return { ...bonusCache.status, festDouble: settings.festDouble, daily: settings.daily };
}
// Multiplier for a live gift, decided (and stored on the event) the moment it arrives.
function stampMult(e) {
  const { mult, why } = giftMult(e.giftName, e.ts, bonusSettings());
  if (mult === 2) { e.mult = 2; e.why = why; }
  return e;
}
const publicBonus = () => {
  const b = bonusNow();
  return { active: b.active, endsAt: b.endsAt, nextStart: b.nextStart, festDouble: b.festDouble };
};

const HISTORY_SHOWN = 10; // admin page shows the latest 10; 'Show all' and name search ask for everything
// Every gift that earned an ornament in the current giveaway, newest first (read-only list for Olivia).
function historySnapshot(all = false) {
  const items = buildQueue(events).map(({ nickname, userId, size, coins, ts, id, mult, why }) => {
    const e = events[Number(id)];
    return { id, nickname: nickname ?? userId, size, coins, giftName: e?.giftName ?? null, manual: e?.type === 'adjust', ts,
      mult, why, entries: giftEntries(coins, mult) };
  }).reverse();
  const medium = items.filter((i) => i.size === 'medium').length;
  return {
    items: all ? items : items.slice(0, HISTORY_SHOWN),
    total: items.length, medium, large: items.length - medium,
    people: new Set(buildQueue(events).map((i) => i.userId)).size,
    locked: !!derived().result, // after a winner is drawn, 2x fixes are no longer allowed
    now: Date.now(),
  };
}

// Everyone in the draw pool, in the exact order the draw walks them (for the on-screen reveal).
const poolOf = (rows) => rows.filter((r) => r.eligible && r.entries > 0).map((r) => ({ userId: r.userId, nickname: r.nickname ?? r.userId, entries: r.entries }));

function snapshot() {
  const { active, result, rows } = derived();
  const entrants = rows.filter((r) => r.entries > 0);
  const others = rows.filter((r) => r.entries === 0); // sent coins but no qualifying gift yet
  return {
    active,
    started: derived().startIdx !== -1,
    draws: derived().winners.length,
    updatedAt: Date.now(),
    totalCoins: rows.reduce((s, r) => s + r.coins, 0),
    totalEntries: rows.filter((r) => r.eligible).reduce((s, r) => s + r.entries, 0),
    viewers: rows.length,
    entrants: entrants.length,
    board: entrants.slice(0, 300).map(publicRow),
    others: { count: others.length, top: others.slice(0, 15).map((r) => ({ nickname: r.nickname, coins: r.coins })) },
    ornamentTotals: rows.reduce(
      (t, r) => ({ medium: t.medium + r.rewards.medium, large: t.large + r.rewards.large }),
      { medium: 0, large: 0 },
    ),
    bonus: publicBonus(),
    winner: result ? { nickname: result.nickname, coins: result.coins, entries: result.entries, seed: result.seed, at: result.ts } : null,
  };
}
const publicRow = (r) => ({ rank: r.rank, userId: r.userId, nickname: r.nickname, coins: r.coins, rewards: r.rewards, entries: r.entries, eligible: r.eligible, odds: r.odds });

// ---- OBS overlay: live popups over Server-Sent Events ----
// Every qualifying gift (single gift of 1,000+ coins, while the giveaway runs) is pushed to
// connected overlays. The last 2 minutes are kept so a reconnecting overlay can catch up.
const overlayClients = new Set();
const recentPopups = [];
const RECENT_MS = 2 * 60 * 1000;
let popupSeq = 0;
function broadcast(popup) {
  popup.id = `${popup.ts}-${++popupSeq}`;
  recentPopups.push(popup);
  while (recentPopups.length && recentPopups[0].ts < Date.now() - RECENT_MS) recentPopups.shift();
  const frame = `id: ${popup.id}\nevent: popup\ndata: ${JSON.stringify(popup)}\n\n`;
  for (const res of overlayClients) { try { res.write(frame); } catch { overlayClients.delete(res); } }
}
function popupFor(e, kind) {
  const coins = Math.abs(e.coins);
  if (e.coins <= 0 || coins < 1000) return null; // only qualifying gifts get a popup
  const r = rewards(coins);
  const row = derived().rows.find((x) => x.userId === e.userId);
  const mult = e.mult === 2 ? 2 : 1;
  return {
    kind, ts: Date.now(), nickname: e.nickname ?? e.userId, coins, giftName: e.giftName ?? null,
    size: r.large ? 'large' : 'medium', entriesGained: giftEntries(coins, mult), mult, why: mult === 2 ? e.why ?? 'manual' : null,
    totalEntries: row?.entries ?? giftEntries(coins, mult), rank: row?.rank ?? null,
  };
}
// Tell overlays when bonus time switches on or off (checked every 15s, and sent on connect).
const bonusFrame = () => `event: bonus\ndata: ${JSON.stringify(publicBonus())}\n\n`;
let lastBonusActive = null;
setInterval(() => {
  const on = bonusNow().active;
  if (on === lastBonusActive) return;
  lastBonusActive = on;
  const frame = bonusFrame();
  for (const res of overlayClients) { try { res.write(frame); } catch { overlayClients.delete(res); } }
}, 15_000);
function notifyOverlay(e, kind) {
  if (!derived().active) return;
  const p = popupFor(e, kind);
  if (p) broadcast(p);
}
// ---- GTA 6 ending popups: every new follower gets a random ending (docs/endings.html) ----
// Sent on the same overlay stream as 'ending' events (the gift overlay ignores them).
// One ending per viewer every 12 hours, so unfollow/refollow can't farm rerolls.
const recentEndings = [];
const endingGiven = new Map(); // userId -> ts
const REROLL_MS = 12 * 60 * 60 * 1000;
function sendEnding(nickname, ending, kind) {
  const p = { kind, ts: Date.now(), id: `e${Date.now()}-${++popupSeq}`, nickname, ending: ending.id, tier: ending.tier, title: ending.title, img: ending.img };
  recentEndings.push(p);
  while (recentEndings.length && recentEndings[0].ts < Date.now() - RECENT_MS) recentEndings.shift();
  const frame = `event: ending\ndata: ${JSON.stringify(p)}\n\n`;
  for (const res of overlayClients) { try { res.write(frame); } catch { overlayClients.delete(res); } }
  return p;
}
function onFollow(data) {
  const userId = String(data?.user?.userId ?? data?.user?.uniqueId ?? data?.userId ?? data?.uniqueId ?? '');
  const nickname = String(data?.user?.nickname ?? data?.nickname ?? data?.user?.uniqueId ?? data?.uniqueId ?? 'New follower').slice(0, 60);
  const now = Date.now();
  if (userId) {
    if (now - (endingGiven.get(userId) ?? 0) < REROLL_MS) return null;
    endingGiven.set(userId, now);
    if (endingGiven.size > 5000) for (const [k, t] of endingGiven) if (now - t >= REROLL_MS) endingGiven.delete(k);
  }
  const ending = pickEnding(() => randomInt(0, 2 ** 32) / 2 ** 32);
  console.log(`FOLLOW ${nickname} -> ${ending.title} (${ending.tier})`);
  return sendEnding(nickname, ending, 'follow');
}

// Keep idle connections alive through Railway's proxy.
setInterval(() => { for (const res of overlayClients) { try { res.write(': ping\n\n'); } catch { overlayClients.delete(res); } } }, 20_000);

// ---- Subathon timer: TikTok coins and Twitch subs/bits add time ----
// Its own append-only log, so the giveaway's log and rules are untouched.
const SUB_LOG = path.join(DATA_DIR, 'subathon.jsonl');
const subLog = [];
if (fs.existsSync(SUB_LOG)) {
  for (const [n, line] of fs.readFileSync(SUB_LOG, 'utf8').split('\n').entries()) {
    if (!line) continue;
    try { subLog.push(JSON.parse(line)); } catch { console.error(`Skipping unreadable subathon log line ${n + 1}`); }
  }
}
const subState = (now = Date.now()) => ({ ...subReduce(subLog, now), now });
const subFrame = () => `event: subathon\ndata: ${JSON.stringify(subState())}\n\n`;
const sendAll = (frame) => { for (const res of overlayClients) { try { res.write(frame); } catch { overlayClients.delete(res); } } };
const recentAdds = [];
function subAppend(e) {
  subLog.push(e);
  fs.appendFileSync(SUB_LOG, JSON.stringify(e) + '\n');
  sendAll(subFrame());
}
function sendTimeAdd(p) {
  p.id = `t${p.ts}-${++popupSeq}`;
  recentAdds.push(p);
  while (recentAdds.length && recentAdds[0].ts < Date.now() - RECENT_MS) recentAdds.shift();
  sendAll(`event: timeadd\ndata: ${JSON.stringify(p)}\n\n`);
}
// Add time for one gift. g: {platform, kind, nickname, what, coins|tier+count|bits}. Returns the add or null.
function subathonGift(g) {
  const st = subState();
  const want = secondsFor(g, st.rates) * 1000;
  const a = applicable(st, Math.round(want));
  if (!a) return null; // timer not running: gifts add nothing
  const e = { type: 'sub_add', ts: Date.now(), ms: a.ms, wantMs: Math.round(want), capped: a.capped, ...g };
  subAppend(e);
  sendTimeAdd({ kind: 'live', ts: e.ts, platform: g.platform, nickname: g.nickname, what: g.what, ms: a.ms, capped: a.capped });
  console.log(`SUBATHON +${fmtDuration(a.ms)} ${g.platform} ${g.nickname} (${g.what})${a.capped ? ' [capped]' : ''}`);
  return e;
}
const tierLabel = (ev) => (ev.prime ? 'Prime sub' : `Tier ${ev.tier} sub`);
let twitch = null;
if (TWITCH_CHANNEL) {
  twitch = startTwitch({
    channel: TWITCH_CHANNEL,
    onEvent: (ev) => {
      if (ev.kind === 'sub') {
        subathonGift({ platform: 'twitch', kind: 'sub', tier: ev.tier, count: 1, nickname: ev.user,
          what: ev.gift ? `gifted a ${tierLabel(ev).replace('Prime', 'Tier 1')}${ev.recipient ? ` to ${ev.recipient}` : ''}` : tierLabel(ev) });
      } else if (ev.kind === 'bits') {
        subathonGift({ platform: 'twitch', kind: 'bits', bits: ev.bits, nickname: ev.user, what: `${new Intl.NumberFormat('en-US').format(ev.bits)} bits` });
      }
    },
  });
}

// ---- TikTok listener ----
// Shared status, shown on the admin page via /health.
const tiktok = { username: TIKTOK_USERNAME ?? null, connected: false, connectedSince: 0, lastEventAt: 0, lastError: null, lastErrorAt: 0, signKey: !!process.env.SIGN_API_KEY };

if (TIKTOK_USERNAME) {
  // Reconnect rules (polite to TikTok, but never stuck on an old stream):
  // - she's offline: check about every OFFLINE_CHECK_SEC (default 90s) +/- 25% jitter
  // - the connection drops mid-stream: one quick retry after 10s, then the slow check
  // - the stream ends: drop it and go back to the slow check, which finds her NEXT stream
  // - the connection goes quiet (no events for STALE_SEC, default 180s) while "connected":
  //   treat it as dead (e.g. stuck on a stream that already ended) and reconnect
  const OFFLINE_CHECK_MS = Number(process.env.OFFLINE_CHECK_SEC ?? 90) * 1000;
  const STALE_MS = Number(process.env.STALE_SEC ?? 180) * 1000;
  const CONNECT_TIMEOUT_MS = 45_000;
  let retryTimer = null;
  let current = null;

  const slowDelay = () => OFFLINE_CHECK_MS * (0.75 + Math.random() * 0.5);
  const scheduleRetry = (ms) => {
    if (retryTimer) return; // never stack timers
    retryTimer = setTimeout(() => { retryTimer = null; connect(); }, ms);
  };
  function dropConnection(reason, retryMs) {
    const old = current;
    current = null;
    tiktok.connected = false;
    if (old) { try { Promise.resolve(old.disconnect()).catch(() => {}); } catch {} }
    const ms = retryMs ?? slowDelay();
    console.log(`${reason}; checking again in ${Math.round(ms / 1000)}s`);
    scheduleRetry(ms);
  }

  // Connecting uses the Euler Stream sign server, which has a DAILY limit (higher with a free
  // SIGN_API_KEY). So while she's offline, check TikTok's own live status first (no signing)
  // and only start a real connection once she's actually live.
  const connect = async () => {
    try {
      const probe = new TikTokLiveConnection(TIKTOK_USERNAME, {});
      if (!(await probe.fetchIsLive())) { scheduleRetry(slowDelay()); return; }
    } catch (err) {
      console.log(`Live check failed (${String(err?.message ?? err).slice(0, 80)}); trying a full connect`);
    }
    const conn = new TikTokLiveConnection(TIKTOK_USERNAME, {});
    current = conn;
    const alive = () => { tiktok.lastEventAt = Date.now(); };
    // Any of these counts as proof the connection is alive (viewer-count updates arrive every few seconds).
    for (const ev of [WebcastEvent.ROOM_USER, WebcastEvent.CHAT, WebcastEvent.MEMBER, WebcastEvent.LIKE, WebcastEvent.SOCIAL]) {
      conn.on(ev, () => { if (conn === current) alive(); });
    }
    conn.on(WebcastEvent.GIFT, (data) => {
      if (conn !== current) return;
      alive();
      const e = giftToEvent(data);
      // Log every gift message (counted or not) so problems are visible in Railway logs.
      try {
        console.log('GIFT', JSON.stringify({
          counted: !!e && currentState().active,
          active: currentState().active,
          user: data?.user?.nickname ?? data?.nickname,
          userId: data?.user?.userId ?? data?.user?.idStr ?? data?.userId,
          giftId: data?.giftId,
          giftName: data?.gift?.name ?? data?.giftDetails?.giftName ?? data?.giftName,
          giftType: data?.gift?.type ?? data?.giftDetails?.giftType ?? data?.giftType,
          diamondCount: data?.gift?.diamondCount ?? data?.giftDetails?.diamondCount ?? data?.diamondCount,
          repeatCount: data?.repeatCount,
          repeatEnd: data?.repeatEnd,
        }));
      } catch {}
      if (!e) return;
      if (e.msgId && seen.has(e.msgId)) return;
      if (e.msgId) seen.add(e.msgId);
      // Subathon: every gift adds time, whether or not the giveaway is running.
      try {
        const repeat = Math.max(Number(data?.repeatCount ?? 1), 1);
        subathonGift({ platform: 'tiktok', coins: e.coins, nickname: e.nickname ?? e.userId,
          what: `${repeat > 1 ? `${repeat}x ` : ''}${e.giftName ?? 'a gift'}` });
      } catch (err) { console.error('subathon gift', err); }
      if (!currentState().active) return;
      stampMult(e);
      append(e);
      notifyOverlay(e, 'gift');
      console.log(`+${e.coins} coins from ${e.nickname} (${e.giftName})${e.mult === 2 ? ` x2 ${e.why}` : ''}`);
    });
    conn.on(WebcastEvent.FOLLOW, (data) => { if (conn !== current) return; alive(); try { onFollow(data); } catch (err) { console.error('follow handler', err); } });
    conn.on(WebcastEvent.STREAM_END, () => { if (conn === current) dropConnection('Stream ended'); });
    conn.on(ControlEvent.DISCONNECTED, () => {
      if (conn !== current) return;
      dropConnection('Disconnected mid-stream', tiktok.connected ? 10_000 : undefined);
    });
    conn.on(ControlEvent.ERROR, (err) => console.error('TikTok error:', String(err?.message ?? err?.info ?? JSON.stringify(err) ?? err).slice(0, 160)));

    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('connect timed out')), CONNECT_TIMEOUT_MS));
    Promise.race([conn.connect(), timeout]).then(
      () => {
        if (conn !== current) return;
        tiktok.connected = true; tiktok.connectedSince = Date.now(); tiktok.lastError = null; alive();
        console.log(`Connected to @${TIKTOK_USERNAME}'s LIVE`);
      },
      (err) => {
        if (conn !== current) return;
        const msg = String(err?.message ?? err);
        tiktok.lastError = /rate.?limit/i.test(msg) ? 'rate_limited' : msg.slice(0, 120);
        tiktok.lastErrorAt = Date.now();
        dropConnection(`Not connected: ${msg.split('\n')[0].slice(0, 160)}`);
      },
    );
  };

  // Watchdog: a connection that has gone silent is treated as dead and replaced.
  setInterval(() => {
    if (tiktok.connected && Date.now() - tiktok.lastEventAt > STALE_MS) {
      dropConnection(`No activity for ${Math.round(STALE_MS / 1000)}s, reconnecting`, 5_000);
    }
  }, 30_000);

  connect();
} else {
  console.warn('TIKTOK_USERNAME not set: running API only.');
}

// ---- HTTP API ----
const json = (res, code, body) => {
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': ALLOW_ORIGIN,
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Cache-Control': 'no-store',
  });
  res.end(code === 204 ? undefined : JSON.stringify(body));
};
const MAX_BODY = 20_000;
const readBody = (req) => new Promise((resolve) => {
  let s = '';
  req.on('data', (c) => { s += c; if (s.length > MAX_BODY) { req.destroy(); resolve({}); } });
  req.on('end', () => { try { const b = JSON.parse(s || '{}'); resolve(b && typeof b === 'object' ? b : {}); } catch { resolve({}); } });
});
const cleanText = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : undefined);

async function handle(req, res) {
  if (req.method === 'OPTIONS') return json(res, 204);
  const url = new URL(req.url, 'http://x');

  // ---- public ----
  if (req.method === 'GET' && url.pathname === '/overlay/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': ALLOW_ORIGIN,
    });
    res.write('retry: 3000\n: connected\n\n' + bonusFrame() + subFrame());
    overlayClients.add(res);
    req.on('close', () => overlayClients.delete(res));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/overlay/recent') {
    const since = Number(url.searchParams.get('since') ?? 0);
    const cutoff = Date.now() - RECENT_MS;
    return json(res, 200, { popups: recentPopups.filter((p) => p.ts > since && p.ts >= cutoff), endings: recentEndings.filter((p) => p.ts > since && p.ts >= cutoff), timeadds: recentAdds.filter((p) => p.ts > since && p.ts >= cutoff), subathon: subState(), bonus: publicBonus(), now: Date.now() });
  }
  if (req.method === 'GET' && url.pathname === '/leaderboard') return json(res, 200, snapshot());
  if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { ok: true, tiktok, twitch, now: Date.now() });
  if (req.method === 'GET' && url.pathname === '/subathon/state') return json(res, 200, subState());
  if (req.method === 'GET' && url.pathname === '/lookup') {
    // "Find yourself": searches EVERYONE (not just the ranked board), at most 5 matches.
    const q = (url.searchParams.get('q') ?? '').slice(0, 40);
    if (q.trim().length < 2) return json(res, 400, { error: 'type at least 2 letters' });
    return json(res, 200, { matches: findViewers(derived().rows, q, 5).map(publicRow), now: Date.now() });
  }

  // ---- admin (password required) ----
  if (req.method === 'POST' && url.pathname.startsWith('/admin/')) {
    if (req.headers.authorization !== `Bearer ${ADMIN_TOKEN}`) {
      await new Promise((r) => setTimeout(r, 1000)); // slow down password guessing
      return json(res, 401, { error: 'unauthorized' });
    }
    const body = await readBody(req);
    const action = url.pathname.slice('/admin/'.length);
    const ts = Date.now();
    const st = derived();

    if (action === 'check') return json(res, 200, { ok: true });
    if (action === 'test-popup') {
      // A clearly fake popup so Olivia can position the overlay in OBS. Never touches the log.
      const large = body.size === 'large';
      const coins = large ? 15000 : 1500;
      broadcast({ kind: 'test', ts: Date.now(), nickname: 'Test Viewer', coins, giftName: large ? 'Test Lion' : 'Test Galaxy', size: large ? 'large' : 'medium', entriesGained: giftEntries(coins), totalEntries: giftEntries(coins), rank: 1 });
      return json(res, 200, { ok: true, overlays: overlayClients.size });
    }
    if (action === 'test-ending') {
      // Fake follower for positioning the endings overlay in OBS. Picks randomly unless an ending id is given.
      const ending = ENDINGS.find((x) => x.id === body.ending) ?? pickEnding();
      sendEnding('Test Follower', ending, 'test');
      return json(res, 200, { ok: true, ending: ending.title, overlays: overlayClients.size });
    }
    // ---- subathon timer ----
    if (action === 'subathon') return json(res, 200, subState());
    if (action === 'subathon-history') {
      // The latest time changes of the current timer (since its last start), newest first.
      let from = 0;
      for (let i = subLog.length - 1; i >= 0; i--) if (subLog[i].type === 'sub_start') { from = i; break; }
      const items = [];
      for (let i = subLog.length - 1; i >= from && items.length < 40; i--) {
        const e = subLog[i];
        if (e.type !== 'sub_add') continue;
        items.push({ id: String(i), ts: e.ts, platform: e.platform, nickname: e.nickname ?? null, what: e.what ?? null, ms: e.ms, capped: !!e.capped });
      }
      return json(res, 200, { items, now: Date.now() });
    }
    if (action === 'subathon-start') {
      const minutes = Number(body.minutes);
      if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 7 * 24 * 60) return json(res, 400, { error: 'Start length must be between 1 minute and 7 days.' });
      const cur = subState();
      if ((cur.status === 'running' || cur.status === 'paused') && body.force !== true) return json(res, 409, { error: 'The timer is already running. End it first to start over.' });
      subAppend({ type: 'sub_start', ts, minutes });
      return json(res, 200, subState());
    }
    if (action === 'subathon-pause') { if (subState().status === 'running') subAppend({ type: 'sub_pause', ts }); return json(res, 200, subState()); }
    if (action === 'subathon-resume') { if (subState().status === 'paused') subAppend({ type: 'sub_resume', ts }); return json(res, 200, subState()); }
    if (action === 'subathon-end') {
      const cur = subState();
      if (cur.status === 'running' || cur.status === 'paused') subAppend({ type: 'sub_end', ts });
      return json(res, 200, subState());
    }
    if (action === 'subathon-add') {
      // Manual time: positive adds, negative removes. Ignores the cap only when removing.
      const seconds = Number(body.seconds);
      if (!Number.isFinite(seconds) || seconds === 0 || Math.abs(seconds) > 7 * 86400) return json(res, 400, { error: 'seconds must be a non-zero number (up to 7 days)' });
      const a = applicable(subState(), Math.round(seconds * 1000));
      if (!a) return json(res, 409, { error: 'The timer is not running. Start it first.' });
      const note = cleanText(body.note, 120);
      subAppend({ type: 'sub_add', ts, ms: a.ms, wantMs: Math.round(seconds * 1000), capped: a.capped, platform: 'manual', nickname: note ?? null, what: note ?? 'manual' });
      if (a.ms > 0 && body.announce === true) sendTimeAdd({ kind: 'manual', ts, platform: 'manual', nickname: note || 'Bonus time', what: 'added by Olivia', ms: a.ms, capped: a.capped });
      return json(res, 200, { ...subState(), applied: a.ms, capped: a.capped });
    }
    if (action === 'subathon-settings') {
      const cur = subState();
      const capHours = body.capHours === undefined ? cur.capMs / 3_600_000 : Number(body.capHours);
      if (!Number.isFinite(capHours) || capHours < 0 || capHours > 24 * 30) return json(res, 400, { error: 'Max length must be 0 (no cap) to 720 hours.' });
      subAppend({ type: 'sub_settings', ts, rates: cleanRates(body.rates ?? {}, cur.rates), capMs: Math.round(capHours * 3_600_000) });
      return json(res, 200, subState());
    }
    if (action === 'subathon-test') {
      // A clearly fake "time added" popup for positioning. Never touches the timer or the log.
      const r = subState().rates ?? DEFAULT_RATES;
      const big = body.big === true;
      const g = body.platform === 'twitch'
        ? (big ? { platform: 'twitch', kind: 'sub', tier: 3, count: 1, what: 'Tier 3 sub' } : { platform: 'twitch', kind: 'bits', bits: 500, what: '500 bits' })
        : (big ? { platform: 'tiktok', coins: 44999, what: 'TikTok Universe' } : { platform: 'tiktok', coins: 1000, what: 'Galaxy' });
      sendTimeAdd({ kind: 'test', ts, platform: g.platform, nickname: 'Test Viewer', what: g.what, ms: Math.round(secondsFor(g, r) * 1000), capped: false });
      return json(res, 200, { ok: true, overlays: overlayClients.size });
    }
    if (action === 'history') return json(res, 200, historySnapshot(body.all === true));
    if (action === 'viewers') {
      // Everyone who has sent a gift, for the "add or remove a gift" picker.
      const list = st.rows.map((r) => ({ userId: r.userId, nickname: r.nickname ?? r.userId, coins: r.coins, entries: r.entries }));
      list.sort((a, b) => String(a.nickname).localeCompare(String(b.nickname), undefined, { sensitivity: 'base' }));
      return json(res, 200, { viewers: list });
    }
    if (action === 'start') {
      // Starting wipes the board, so refuse while one is running (guards double-taps and two admins).
      if (st.active) return json(res, 409, { error: 'A giveaway is already running. Stop it first if you really want a new one.' });
      append({ type: 'start', ts });
      return json(res, 200, snapshot());
    }
    if (action === 'resume') {
      // Turn counting back on after a Stop WITHOUT wiping anything.
      if (st.startIdx === -1) return json(res, 409, { error: 'There is no giveaway to resume. Press Start to begin one.' });
      if (!st.active) append({ type: 'resume', ts });
      return json(res, 200, snapshot());
    }
    if (action === 'stop') {
      if (st.active) append({ type: 'stop', ts });
      return json(res, 200, snapshot());
    }
    if (action === 'adjust') {
      // Manual correction: coins = value of ONE gift to add (positive) or to remove (negative).
      const coins = Number(body.coins);
      const userId = cleanText(String(body.userId ?? ''), 64);
      if (!userId || !Number.isFinite(coins) || coins === 0 || Math.abs(coins) > 10_000_000) {
        return json(res, 400, { error: 'userId and a gift value between 1 and 10,000,000 coins are required' });
      }
      const adj = { type: 'adjust', ts, userId, nickname: cleanText(body.nickname, 80) ?? userId, coins: Math.trunc(coins), note: cleanText(body.note, 200) };
      if (adj.coins > 0) {
        if (body.double === true) { adj.mult = 2; adj.why = 'manual'; }
      } else {
        // Removing a gift takes back the entries it actually earned: use the multiplier of the
        // gift this removal cancels (the viewer's latest matching ornament), unless told otherwise.
        const size = Math.abs(adj.coins) >= 10000 ? 'large' : Math.abs(adj.coins) >= 1000 ? 'medium' : null;
        const target = size && buildQueue(events).filter((it) => it.userId === userId && it.size === size && !it.done).pop();
        const mult = body.double === true ? 2 : body.double === false ? 1 : target?.mult ?? 1;
        if (mult === 2) adj.mult = 2;
      }
      append(adj);
      notifyOverlay(adj, 'manual'); // a gift added by hand still gets its on-stream thank-you
      return json(res, 200, snapshot());
    }
    if (action === 'bonus') return json(res, 200, { ...bonusNow(), now: Date.now() });
    if (action === 'bonus-settings') {
      const cur = bonusSettings();
      const d = body.daily ?? {};
      const hhmm = (v, fb) => (typeof v === 'string' && /^([01]?\d|2[0-3]):[0-5]\d$/.test(v) ? v : fb);
      const date = (v, fb) => (v === '' || v === null ? '' : typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : fb);
      let tz = typeof d.tz === 'string' ? d.tz : cur.daily.tz;
      try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { return json(res, 400, { error: 'unknown time zone' }); }
      const next = {
        type: 'bonus_settings', ts,
        festDouble: typeof body.festDouble === 'boolean' ? body.festDouble : cur.festDouble,
        daily: {
          on: typeof d.on === 'boolean' ? d.on : cur.daily.on,
          start: hhmm(d.start, cur.daily.start), end: hhmm(d.end, cur.daily.end), tz,
          untilDate: date(d.untilDate, cur.daily.untilDate),
        },
      };
      if (next.daily.start === next.daily.end) return json(res, 400, { error: 'Start and end time must be different.' });
      append(next);
      return json(res, 200, { ...bonusNow(), now: Date.now() });
    }
    if (action === 'set-mult') {
      // Fix a gift after the fact: make it count double (or back to normal).
      if (st.result) return json(res, 409, { error: 'A winner has already been drawn, so entries are locked.' });
      const id = String(body.id ?? '');
      const mult = body.mult === 2 ? 2 : body.mult === 1 ? 1 : null;
      if (!mult) return json(res, 400, { error: 'mult must be 1 or 2' });
      const item = buildQueue(events).find((it) => it.id === id);
      if (!item) return json(res, 404, { error: 'That gift is not in the current giveaway.' });
      if (item.mult !== mult) append({ type: 'mult', ts, ref: id, mult });
      const after = buildQueue(events).find((it) => it.id === id);
      return json(res, 200, { id, mult: after.mult, why: after.why, entries: giftEntries(after.coins, after.mult) });
    }
    if (action === 'remove-winner') {
      // Take the winner away entirely (not a respin): the giveaway goes back to "no winner yet",
      // entries unlock, and the next draw starts fresh. The draw stays in the log for the record.
      if (!st.result) return json(res, 409, { error: 'There is no winner to remove.' });
      append({ type: 'undraw', ts, userId: st.result.userId, nickname: st.result.nickname, note: cleanText(body.note, 200) });
      return json(res, 200, { removed: { nickname: st.result.nickname }, ...snapshot() });
    }
    if (action === 'drawinfo') {
      // Everything needed to replay the on-screen reveal of the latest draw.
      if (!st.result) return json(res, 404, { error: 'No winner has been drawn yet.' });
      const w = st.result;
      const skip = new Set(w.skip ?? []);
      const rowsThen = aggregate(events.slice(st.startIdx, st.drawIdx), EXCLUDED, st.startIdx).filter((r) => !skip.has(r.userId));
      return json(res, 200, { winner: { userId: w.userId, nickname: w.nickname, coins: w.coins, entries: w.entries }, seed: w.seed, pick: w.pick, total: w.total, pool: poolOf(rowsThen), skipped: skip.size, respin: (st.winners.length > 1), at: w.ts });
    }
    if (action === 'draw') {
      if (st.active) return json(res, 409, { error: 'Stop the giveaway before drawing.' });
      // A second draw is a respin: only with force. By default a respin skips anyone who already won.
      if (st.result && body.force !== true) return json(res, 409, { error: `A winner was already drawn: ${st.result.nickname}.`, winner: { nickname: st.result.nickname } });
      const skipIds = st.result && body.skipPrevious !== false ? [...new Set(st.winners)] : [];
      const skip = new Set(skipIds);
      const rows = st.rows.filter((r) => !skip.has(r.userId));
      const seed = cleanText(body.seed, 100) ?? randomBytes(16).toString('hex');
      const r = draw(rows, seed);
      if (!r) return json(res, 400, { error: skipIds.length ? 'Nobody else has entries to respin to.' : 'Nobody has any entries yet (a single gift must be 1,000+ coins to earn an ornament and entries).' });
      append({ type: 'draw', ts, userId: r.winner.userId, nickname: r.winner.nickname, coins: r.winner.coins, entries: r.winner.entries, seed, pick: r.pick, total: r.total, skip: skipIds, respin: !!st.result });
      return json(res, 200, { winner: publicRow(r.winner), seed, pick: r.pick, total: r.total, pool: poolOf(rows), skipped: skipIds.length, respin: !!st.result });
    }
    return json(res, 404, { error: 'unknown action' });
  }
  json(res, 404, { error: 'not found' });
}

http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error('Request failed:', req.method, req.url, String(err?.message ?? err).slice(0, 200));
    if (!res.headersSent) json(res, 500, { error: 'server error' }); else res.end();
  });
}).listen(PORT, () => console.log(`API on :${PORT}`));

// Never let one bad event take the whole server (and the giveaway) down.
process.on('uncaughtException', (err) => console.error('Uncaught:', String(err?.stack ?? err).slice(0, 400)));
process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', String(err?.message ?? err).slice(0, 200)));
