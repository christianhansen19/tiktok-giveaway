import { createHash } from 'node:crypto';

// RULES
// Only a SINGLE gift of 1,000+ coins counts (a streak counts as one gift at its total).
// Small gifts never add up: two 500-coin gifts earn nothing.
// 1. One ornament per qualifying gift (one name written per gift):
//      1,000 - 9,999 coins -> 1 medium ornament
//      10,000+ coins       -> 1 large ornament
// 2. Entries for the draw come only from qualifying gifts: 1 per 1,000 coins, rounded down
//    per gift. 15,000 = 1 large ornament and 15 entries. 1,500 = 1 medium, 1 entry.
//    A viewer's chance to win = their entries / all eligible entries.
export const MIN_GIFT = 1000;
export const LARGE_MIN = 10000;
export const TIERS = [
  { key: 'medium', min: MIN_GIFT },
  { key: 'large', min: LARGE_MIN },
];

// Ornament earned by ONE gift worth `coins` (at most one).
export function rewards(coins) {
  return {
    medium: coins >= MIN_GIFT && coins < LARGE_MIN ? 1 : 0,
    large: coins >= LARGE_MIN ? 1 : 0,
  };
}

// Draw entries earned by ONE gift worth `coins`. `mult` = 2 for doubled gifts (LIVE Fest
// gifts and gifts sent during bonus time). Only entries double: the 1,000-coin minimum and
// the ornament size always use the real coins.
export function giftEntries(coins, mult = 1) {
  return coins >= MIN_GIFT ? Math.floor(coins / 1000) * (mult === 2 ? 2 : 1) : 0;
}

// TikTok LIVE Fest gifts all carry "Fest" in their name (LIVE FEST 26, FEST World, ...).
export function isFestGift(name) {
  return /fest/i.test(String(name ?? ''));
}

// ---- Double-entry bonus time ----
// A daily window in a given time zone (default 9-10 PM Eastern, TikTok's reported Bonus Hour),
// active until `untilDate` (inclusive, that zone's calendar date). Windows may cross midnight.
export const DEFAULT_BONUS = {
  festDouble: true,
  daily: { on: true, start: '21:00', end: '22:00', tz: 'America/New_York', untilDate: '2026-12-21' },
};
const fmtCache = new Map();
function zoned(ts, tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    fmtCache.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(ts)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, min: Number(p.hour) * 60 + Number(p.minute) };
}
const toMin = (hhmm) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm ?? ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
const prevDate = (d) => new Date(Date.parse(`${d}T12:00:00Z`) - 864e5).toISOString().slice(0, 10);

// Is `ts` inside the daily bonus window?
export function inBonusWindow(ts, daily) {
  if (!daily?.on) return false;
  const start = toMin(daily.start), end = toMin(daily.end);
  if (start == null || end == null || start === end) return false;
  let tz = daily.tz || 'America/New_York';
  let z;
  try { z = zoned(ts, tz); } catch { z = zoned(ts, (tz = 'America/New_York')); }
  let inside, windowDate = z.date;
  if (start < end) inside = z.min >= start && z.min < end;
  else { // crosses midnight: the part after midnight belongs to the previous day's window
    inside = z.min >= start || z.min < end;
    if (z.min < end) windowDate = prevDate(z.date);
  }
  if (!inside) return false;
  return !daily.untilDate || windowDate <= daily.untilDate;
}

// Multiplier for a live gift at the moment it arrives: Fest gifts and bonus time = 2x (never 4x).
export function giftMult(giftName, ts, settings = DEFAULT_BONUS) {
  if (settings?.festDouble !== false && isFestGift(giftName)) return { mult: 2, why: 'fest' };
  if (inBonusWindow(ts, settings?.daily)) return { mult: 2, why: 'bonus' };
  return { mult: 1, why: null };
}

// Bonus status at `ts`: whether it's on, when it ends, and when the next window starts
// (found by stepping minute by minute, at most 2 days ahead).
export function bonusStatus(ts, settings = DEFAULT_BONUS) {
  const daily = settings?.daily;
  const minute = Math.floor(ts / 60000) * 60000;
  const active = inBonusWindow(ts, daily);
  let endsAt = null, nextStart = null;
  for (let t = minute + 60000, n = 0; n < 2 * 1440; t += 60000, n++) {
    const on = inBonusWindow(t, daily);
    if (active && !on) { endsAt = t; break; }
    if (!active && on) { nextStart = t; break; }
  }
  return { active, endsAt, nextStart };
}

// Convert a raw TikTok gift message into a log event, or null if it should not count yet.
// Streakable gifts (giftType 1) fire repeatedly while a streak runs; only the final
// message (repeatEnd = true) carries the full repeatCount, so we count only that one.
// Coins = diamondCount (the gift's coin price) x repeatCount.
export function giftToEvent(data, now = Date.now()) {
  const g = data?.gift ?? data?.giftDetails ?? {};
  const giftType = g.type ?? g.giftType ?? data?.giftType;
  const repeatEnd = !!data?.repeatEnd;
  if (giftType === 1 && !repeatEnd) return null; // streak still running
  const unit = Number(g.diamondCount ?? data?.diamondCount ?? 0);
  const repeat = Math.max(Number(data?.repeatCount ?? 1), 1);
  const coins = unit * repeat;
  const user = data?.user ?? data ?? {};
  const userId = String(user.userId ?? user.idStr ?? user.uniqueId ?? '');
  if (!userId || !(coins > 0)) return null;
  return {
    type: 'gift',
    ts: now,
    userId,
    uniqueId: user.uniqueId,
    nickname: user.nickname ?? user.uniqueId,
    giftId: data?.giftId,
    giftName: g.name ?? g.giftName ?? data?.giftName,
    coins,
    msgId: data?.common?.msgId != null ? String(data.common.msgId) : undefined,
  };
}

// Rebuild per-viewer results from the event log (the log is the source of truth).
// events: gift {coins} = one gift; adjust {coins} = add one gift of that value (positive)
// or remove a mistakenly counted gift of that value (negative).
// `offset` = position of events[0] in the full log, so 'mult' overrides (which point at a
// gift by its log position) line up when a slice of the log is passed in.
// Each gift's multiplier = the latest 'mult' override for it, else the one stamped when logged.
export function multOverrides(events) {
  const m = new Map();
  for (const e of events) if (e.type === 'mult') m.set(String(e.ref), e.mult === 2 ? 2 : 1);
  return m;
}
export function aggregate(events, excluded = new Set(), offset = 0) {
  const byUser = new Map();
  const over = multOverrides(events);
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (e.type !== 'gift' && e.type !== 'adjust') continue;
    const u = byUser.get(e.userId) ?? {
      userId: e.userId, nickname: e.nickname, coins: 0, entries: 0, orn: { medium: 0, large: 0 },
    };
    const sign = e.coins < 0 ? -1 : 1;
    const value = Math.abs(e.coins);
    const r = rewards(value);
    for (const t of TIERS) u.orn[t.key] += sign * r[t.key];
    const mult = over.get(String(offset + i)) ?? e.mult ?? 1;
    u.entries += sign * giftEntries(value, mult);
    u.coins += e.coins;
    if (e.nickname) u.nickname = e.nickname; // latest nickname wins
    byUser.set(e.userId, u);
  }

  const viewers = [...byUser.values()].filter((u) => u.coins > 0).map((u) => ({
    ...u,
    rewards: { medium: Math.max(u.orn.medium, 0), large: Math.max(u.orn.large, 0) },
    entries: Math.max(u.entries, 0),
    eligible: !excluded.has(u.userId),
  }));
  // Excluded users (streamer, mods, bots) still appear on the board but are not in the draw pool.
  const poolEntries = viewers.filter((v) => v.eligible).reduce((s, v) => s + v.entries, 0);

  let nextRank = 1;
  return viewers
    .sort((a, b) => b.entries - a.entries || b.coins - a.coins)
    .map((v) => ({
      rank: v.entries > 0 ? nextRank++ : null, // only viewers with entries are ranked
      userId: v.userId,
      nickname: v.nickname,
      coins: v.coins,
      rewards: v.rewards,
      entries: v.entries,
      eligible: v.eligible,
      odds: v.eligible && poolEntries > 0 ? v.entries / poolEntries : 0,
    }));
}

// Find viewers by (part of) their display name, for the public "find yourself" search.
// Viewers with entries come first, then by coins. Returns at most `limit` rows.
export function findViewers(rows, query, limit = 5) {
  const q = String(query ?? '').trim().toLowerCase();
  if (q.length < 2) return [];
  return rows
    .filter((r) => String(r.nickname ?? r.userId).toLowerCase().includes(q))
    .sort((a, b) => b.entries - a.entries || b.coins - a.coins)
    .slice(0, limit);
}

// Deterministic PRNG from a string seed, so the draw can be re-verified on stream.
export function seededRandom(seed) {
  let counter = 0;
  return () => {
    const h = createHash('sha256').update(`${seed}:${counter++}`).digest();
    return h.readUIntBE(0, 6) / 2 ** 48; // [0,1)
  };
}

// Weighted draw: probability = entries / total entries of eligible viewers.
export function draw(board, seed) {
  const pool = board.filter((r) => r.eligible && r.entries > 0);
  const total = pool.reduce((s, r) => s + r.entries, 0);
  if (total <= 0) return null;
  const pick = seededRandom(seed)() * total;
  let acc = 0;
  for (const r of pool) {
    acc += r.entries;
    if (pick < acc) return { winner: r, seed, pick, total };
  }
  return { winner: pool[pool.length - 1], seed, pick, total };
}

// ORNAMENT QUEUE: one item per qualifying gift (= one ornament), oldest first, for the
// current giveaway. Items are derived from the event log, so nothing is stored twice:
//  - each gift / positive manual adjust of 1,000+ coins adds one item (medium or large)
//  - a negative manual adjust cancels the latest still-unwritten item of that size for that viewer
//  - `ornament_check` events mark an item written / un-written (last event wins)
//  - each item carries its entry multiplier (1 or 2), including any 'mult' fix made afterwards
// Item id = "<position in the full log>". The log is append-only, so ids never change.
// Legacy: before the one-ornament-per-gift rule, check-offs used ids like "12-small", "12-large".
// If any legacy id for a gift's position is ticked, that gift counts as written (unless an
// explicit tick/untick on the new id says otherwise), so Olivia is never asked to redo a name.
export function buildQueue(events) {
  const startIdx = events.map((e) => e.type).lastIndexOf('start');
  if (startIdx === -1) return [];
  const items = [];
  const over = multOverrides(events.slice(startIdx));
  const explicit = new Map(); // new-style id -> done
  const legacy = new Map(); // log position -> Set of ticked legacy ids
  const isDone = (id) => {
    if (explicit.has(id)) return explicit.get(id);
    return (legacy.get(id)?.size ?? 0) > 0;
  };
  for (let i = startIdx + 1; i < events.length; i++) {
    const e = events[i];
    if (e.type === 'ornament_check') {
      const id = String(e.itemId);
      if (/^\d+$/.test(id)) explicit.set(id, !!e.done);
      else {
        const pos = id.split('-')[0];
        const set = legacy.get(pos) ?? new Set();
        if (e.done) set.add(id); else set.delete(id);
        legacy.set(pos, set);
      }
      continue;
    }
    if (e.type !== 'gift' && e.type !== 'adjust') continue;
    const value = Math.abs(e.coins);
    const size = value >= LARGE_MIN ? 'large' : value >= MIN_GIFT ? 'medium' : null;
    if (!size) continue;
    if (e.coins >= 0) {
      const id = String(i);
      const set = over.has(id);
      const mult = set ? over.get(id) : (e.mult === 2 ? 2 : 1);
      // why: 'fest' | 'bonus' | 'manual' (doubled by hand) | null
      const why = mult !== 2 ? null : set && e.mult !== 2 ? 'manual' : e.why ?? 'manual';
      items.push({ id, userId: e.userId, nickname: e.nickname, size, coins: e.coins, ts: e.ts, mult, why });
    } else {
      for (let j = items.length - 1; j >= 0; j--) {
        const it = items[j];
        if (it.userId === e.userId && it.size === size && !isDone(it.id)) { items.splice(j, 1); break; }
      }
    }
  }
  return items.map((it) => ({ ...it, done: isDone(it.id) }));
}

// ---- GTA 6 "your ending" follow popups ----
// Each new follower gets one random ending. Weights are out of 20 (5/10/15/20/25/25%).
export const ENDINGS = [
  { id: 'escaped-together', tier: 'legendary', title: 'Escaped Together', weight: 1, img: '1-legendary-escape-together.png' },
  { id: 'jason-caught', tier: 'epic', title: 'Jason Caught', weight: 2, img: '2-epic-lucia-escapes-jason-caught.png' },
  { id: 'jason-dies', tier: 'rare', title: 'Jason Dies', weight: 3, img: '3-rare-jason-dies-saving-lucia.png' },
  { id: 'shootout', tier: 'uncommon', title: 'Shootout', weight: 4, img: '4-uncommon-both-die-in-shootout.png' },
  { id: 'captured', tier: 'common', title: 'Captured', weight: 5, img: '5-common-captured-and-killed.png' },
  { id: 'executed', tier: 'common', title: 'Executed', weight: 5, img: '6-common-executed.png' },
];
const ENDING_TOTAL = ENDINGS.reduce((s, e) => s + e.weight, 0);
// rand() returns [0, 1); pass a seeded one in tests.
export function pickEnding(rand = Math.random) {
  let r = Math.floor(rand() * ENDING_TOTAL);
  for (const e of ENDINGS) { if (r < e.weight) return e; r -= e.weight; }
  return ENDINGS[ENDINGS.length - 1];
}
