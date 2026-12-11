import test from 'node:test';
import assert from 'node:assert/strict';
import { rewards, giftEntries, aggregate, draw, giftToEvent, buildQueue, findViewers } from '../server/logic.js';

const gift = (userId, coins, nickname = userId) => ({ type: 'gift', userId, nickname, coins });
const orn = (r) => `${r.large}L ${r.medium}M`;

test('one gift: nothing under 1,000; medium 1,000-9,999; large 10,000+; never more than one ornament', () => {
  const cases = { 1: '0L 0M', 500: '0L 0M', 999: '0L 0M', 1000: '0L 1M', 1500: '0L 1M', 9999: '0L 1M', 10000: '1L 0M', 12000: '1L 0M', 15000: '1L 0M', 25000: '1L 0M' };
  for (const [coins, want] of Object.entries(cases)) assert.equal(orn(rewards(Number(coins))), want, `${coins} coins`);
});

test('entries per gift: 1 per 1,000 coins rounded down, none under 1,000', () => {
  const cases = { 500: 0, 999: 0, 1000: 1, 1500: 1, 2500: 2, 9999: 9, 10000: 10, 15000: 15, 15500: 15 };
  for (const [coins, want] of Object.entries(cases)) assert.equal(giftEntries(Number(coins)), want, `${coins} coins`);
});

test('15,000 gift = ONE large ornament but 15 entries', () => {
  const [row] = aggregate([gift('a', 15000)]);
  assert.deepEqual(row.rewards, { medium: 0, large: 1 });
  assert.equal(row.entries, 15);
});

test('two 500-coin gifts count for nothing (small gifts never add up)', () => {
  const [row] = aggregate([gift('a', 500), gift('a', 500)]);
  assert.deepEqual(row.rewards, { medium: 0, large: 0 });
  assert.equal(row.entries, 0);
  assert.equal(row.coins, 1000); // still shown as coins sent
});

test('two separate 1,500 gifts = 2 medium ornaments and 2 entries', () => {
  const [row] = aggregate([gift('a', 1500), gift('a', 1500)]);
  assert.deepEqual(row.rewards, { medium: 2, large: 0 });
  assert.equal(row.entries, 2);
});

test('mixed gifts: entries only from qualifying gifts', () => {
  const [row] = aggregate([gift('a', 600), gift('a', 3000), gift('a', 12000), gift('a', 900)]);
  assert.deepEqual(row.rewards, { medium: 1, large: 1 });
  assert.equal(row.entries, 3 + 12);
  assert.equal(row.coins, 600 + 3000 + 12000 + 900);
});

test('streak gifts only count when the streak ends, with full repeatCount', () => {
  const base = { user: { userId: '1', nickname: 'a' }, gift: { type: 1, diamondCount: 5, name: 'Rose' } };
  assert.equal(giftToEvent({ ...base, repeatCount: 3, repeatEnd: false }), null);
  assert.equal(giftToEvent({ ...base, repeatCount: 10, repeatEnd: true }).coins, 50);
});

test('a streak counts as ONE gift at its total (5 x 300 = one 1,500 gift = 1 medium, 1 entry)', () => {
  const base = { user: { userId: '1', nickname: 'a' }, gift: { type: 1, diamondCount: 300, name: 'Gift' } };
  const e = giftToEvent({ ...base, repeatCount: 5, repeatEnd: 1 });
  assert.equal(e.coins, 1500);
  const [row] = aggregate([e]);
  assert.deepEqual(row.rewards, { medium: 1, large: 0 });
  assert.equal(row.entries, 1);
});

test('current connector shape: price lives in data.gift, repeatEnd is 0/1', () => {
  const msg = { giftId: '5655', repeatCount: 1, user: { userId: '7675183019858723853', nickname: 'goatedfrfr' }, gift: { type: 1, diamondCount: 1, name: 'Rose' } };
  assert.equal(giftToEvent({ ...msg, repeatEnd: 0 }), null);
  const e = giftToEvent({ ...msg, repeatEnd: 1 });
  assert.equal(e.coins, 1);
  assert.equal(e.giftName, 'Rose');
  assert.equal(e.userId, '7675183019858723853');
  const galaxy = giftToEvent({ ...msg, gift: { type: 2, diamondCount: 1000, name: 'Galaxy' }, repeatEnd: 0 });
  assert.equal(galaxy.coins, 1000);
});

test('manual adjust: positive adds one gift of that value, negative removes one', () => {
  const add = aggregate([gift('a', 600), { type: 'adjust', userId: 'a', coins: 1500 }])[0];
  assert.deepEqual(add.rewards, { medium: 1, large: 0 });
  assert.equal(add.entries, 1);
  const undone = aggregate([gift('a', 1500), gift('a', 1500), { type: 'adjust', userId: 'a', coins: -1500 }])[0];
  assert.deepEqual(undone.rewards, { medium: 1, large: 0 });
  assert.equal(undone.entries, 1);
  assert.equal(undone.coins, 1500);
  assert.equal(aggregate([gift('a', 12000), { type: 'adjust', userId: 'a', coins: -12000 }]).length, 0);
});

test('board ranks by entries, then coins; excluded users are on the board but not in the pool', () => {
  // host 20 entries; a 6,000 = 6; b two 1,500 = 2; c 900 = 0
  const b = aggregate([gift('a', 6000), gift('b', 1500), gift('b', 1500), gift('host', 20000), gift('c', 900)], new Set(['host']));
  assert.deepEqual(b.map((r) => r.userId), ['host', 'a', 'b', 'c']);
  assert.equal(b[0].eligible, false);
  assert.equal(b[0].odds, 0);
  assert.ok(Math.abs(b[1].odds - 6 / 8) < 1e-9); // pool = a(6) + b(2)
  assert.equal(b[3].odds, 0);
});

test('draw is deterministic for a seed and matches entry share over many draws', () => {
  // a: 16,000 = 16; b: 5,000 = 5; c: 1,000 = 1; d: 900 = 0
  const board = aggregate([gift('a', 16000), gift('b', 5000), gift('c', 1000), gift('d', 900)]);
  assert.equal(draw(board, 'x').winner.userId, draw(board, 'x').winner.userId);
  const N = 20000;
  const wins = { a: 0, b: 0, c: 0, d: 0 };
  for (let i = 0; i < N; i++) wins[draw(board, `seed-${i}`).winner.userId]++;
  const total = 16 + 5 + 1;
  assert.equal(wins.d, 0, 'viewer with no entries can never win');
  assert.ok(Math.abs(wins.a / N - 16 / total) < 0.02, `a=${wins.a / N}`);
  assert.ok(Math.abs(wins.b / N - 5 / total) < 0.02, `b=${wins.b / N}`);
  assert.ok(Math.abs(wins.c / N - 1 / total) < 0.02, `c=${wins.c / N}`);
});

test('draw returns null when nobody has entries', () => {
  assert.equal(draw(aggregate([gift('a', 500), gift('a', 500)]), 's'), null);
});

// ---- ornament queue ----
const start = { type: 'start', ts: 0 };
const g = (userId, coins, ts, nickname = userId) => ({ type: 'gift', userId, nickname, coins, ts });

test('queue: one row per qualifying gift; 15,000 = one large row; small gifts add none', () => {
  const q = buildQueue([start, g('a', 15000, 1), g('a', 900, 2), g('a', 500, 3), g('a', 2000, 4)]);
  assert.deepEqual(q.map((i) => i.size), ['large', 'medium']);
  assert.ok(q.every((i) => i.userId === 'a' && !i.done));
});

test('queue: two 1,500 gifts = 2 medium rows, oldest first', () => {
  const q = buildQueue([start, g('a', 1500, 1), g('b', 1500, 2), g('a', 1500, 3)]);
  assert.deepEqual(q.map((i) => [i.userId, i.ts]), [['a', 1], ['b', 2], ['a', 3]]);
});

test('queue: only items after the latest start', () => {
  const q = buildQueue([start, g('a', 1500, 1), { type: 'stop', ts: 2 }, { type: 'start', ts: 3 }, g('b', 1500, 4)]);
  assert.deepEqual(q.map((i) => i.userId), ['b']);
  assert.deepEqual(buildQueue([g('a', 1500, 1)]), []); // no start yet
});

test('queue: check and uncheck, last event wins; later events do not change ids', () => {
  const log = [start, g('a', 1500, 1), g('b', 1500, 2)];
  const [first] = buildQueue(log);
  const checked = [...log, { type: 'ornament_check', itemId: first.id, done: true }];
  assert.deepEqual(buildQueue(checked).map((i) => i.done), [true, false]);
  const undone = [...checked, { type: 'ornament_check', itemId: first.id, done: false }];
  assert.deepEqual(buildQueue(undone).map((i) => i.done), [false, false]);
  const more = [...checked, g('c', 5000, 9)];
  assert.equal(buildQueue(more)[0].id, first.id);
});

test('queue: legacy check-offs (old "<pos>-small/-medium/-large" ids) mark that gift written', () => {
  const log = [start, g('a', 12000, 1), g('b', 1500, 2), g('c', 1500, 3)];
  const withLegacy = [...log,
    { type: 'ornament_check', itemId: '1-small', done: true },   // a's gift, old small
    { type: 'ornament_check', itemId: '2-small', done: true },   // b's gift, ticked...
    { type: 'ornament_check', itemId: '2-small', done: false }]; // ...then un-ticked
  const q = buildQueue(withLegacy);
  assert.deepEqual(q.map((i) => [i.userId, i.done]), [['a', true], ['b', false], ['c', false]]);
  // an explicit new-style un-tick overrides a legacy tick
  const q2 = buildQueue([...withLegacy, { type: 'ornament_check', itemId: '1', done: false }]);
  assert.equal(q2[0].done, false);
});

test('queue: negative adjust removes the latest unwritten item of that size for that viewer', () => {
  const log = [start, g('a', 1500, 1), g('a', 1500, 2), { type: 'adjust', userId: 'a', coins: -1500, ts: 3 }];
  const q = buildQueue(log);
  assert.equal(q.length, 1);
  assert.equal(q[0].ts, 1);
  assert.equal(buildQueue([start, g('a', 12000, 1), { type: 'adjust', userId: 'a', coins: -12000, ts: 2 }]).length, 0);
});

test('queue: negative adjust never cancels an ornament that is already written', () => {
  const base = [start, g('a', 1500, 1)];
  const [it] = buildQueue(base);
  const log = [...base, { type: 'ornament_check', itemId: it.id, done: true }, { type: 'adjust', userId: 'a', coins: -1500, ts: 3 }];
  const q = buildQueue(log);
  assert.equal(q.length, 1);
  assert.equal(q[0].done, true);
});

// ---- ranking and search ----
test('only viewers with entries get a rank; others are unranked but still listed', () => {
  const rows = aggregate([gift('a', 600), gift('b', 3000), gift('c', 1000), gift('d', 900)]);
  assert.deepEqual(rows.map((r) => [r.userId, r.rank]), [['b', 1], ['c', 2], ['d', null], ['a', null]]);
});

test('findViewers: case-insensitive partial match, ranked viewers first, limit, min 2 letters', () => {
  const rows = aggregate([gift('1', 5000, 'Matt Smith'), gift('2', 700, 'matty'), gift('3', 2000, 'MATTHEW'), gift('4', 9000, 'Zed')]);
  assert.deepEqual(findViewers(rows, 'MATT').map((r) => r.userId), ['1', '3', '2']);
  assert.deepEqual(findViewers(rows, 'matt', 2).map((r) => r.userId), ['1', '3']);
  assert.deepEqual(findViewers(rows, 'm'), []); // too short
  assert.deepEqual(findViewers(rows, 'nobody'), []);
  assert.deepEqual(findViewers(rows, '  zed ').map((r) => r.userId), ['4']);
});

// ---- Double entries (LIVE Fest gifts and bonus time) ----
import { isFestGift, giftMult, inBonusWindow, bonusStatus, DEFAULT_BONUS } from '../server/logic.js';

test('double entries: only the entries double; minimum and ornament use real coins', () => {
  assert.equal(giftEntries(1599, 2), 2);
  assert.equal(giftEntries(15000, 2), 30);
  assert.equal(giftEntries(999, 2), 0, 'a 999-coin gift is still nothing, even doubled');
  assert.equal(giftEntries(1500, 1), 1);
  assert.deepEqual(rewards(5000), { medium: 1, large: 0 }, 'ornament unchanged');
});

test('Fest gifts are recognised by name', () => {
  for (const n of ['LIVE FEST 26', 'FEST World', 'Fest Pop', 'LIVE Fest Grand Finale']) assert.ok(isFestGift(n), n);
  for (const n of ['Galaxy', 'Lion', '', null, undefined]) assert.ok(!isFestGift(n), String(n));
});

const ET = (iso) => Date.parse(iso); // helper: UTC instants
const daily = { on: true, start: '21:00', end: '22:00', tz: 'America/New_York', untilDate: '2026-12-21' };

test('bonus window: 9-10 PM Eastern daily until the last day', () => {
  assert.ok(inBonusWindow(ET('2026-12-01T02:00:00Z'), daily), '9:00 PM ET Nov 30');
  assert.ok(inBonusWindow(ET('2026-12-01T02:59:00Z'), daily), '9:59 PM ET');
  assert.ok(!inBonusWindow(ET('2026-12-01T03:00:00Z'), daily), '10:00 PM ET is over');
  assert.ok(!inBonusWindow(ET('2026-12-01T01:59:00Z'), daily), '8:59 PM ET not yet');
  assert.ok(inBonusWindow(ET('2026-12-22T02:30:00Z'), daily), 'last day still counts');
  assert.ok(!inBonusWindow(ET('2026-12-23T02:30:00Z'), daily), 'after the last day');
  assert.ok(!inBonusWindow(ET('2026-12-01T02:30:00Z'), { ...daily, on: false }), 'switched off');
});

test('bonus window crossing midnight belongs to the day it started', () => {
  const late = { ...daily, start: '23:30', end: '00:30' };
  assert.ok(inBonusWindow(ET('2026-12-22T05:15:00Z'), late), '12:15 AM Dec 22 ET = Dec 21 window');
  assert.ok(!inBonusWindow(ET('2026-12-23T05:15:00Z'), late), '12:15 AM Dec 23 ET = Dec 22 window, past the last day');
  assert.ok(inBonusWindow(ET('2026-12-02T04:45:00Z'), late), '11:45 PM ET');
});

test('gift multiplier: Fest or bonus = 2x, both together still 2x', () => {
  const s = { festDouble: true, daily };
  const inside = ET('2026-12-01T02:30:00Z'), outside = ET('2026-12-01T05:00:00Z');
  assert.deepEqual(giftMult('Galaxy', outside, s), { mult: 1, why: null });
  assert.deepEqual(giftMult('FEST World', outside, s), { mult: 2, why: 'fest' });
  assert.deepEqual(giftMult('Galaxy', inside, s), { mult: 2, why: 'bonus' });
  assert.equal(giftMult('FEST World', inside, s).mult, 2);
  assert.deepEqual(giftMult('FEST World', outside, { ...s, festDouble: false }), { mult: 1, why: null });
  assert.ok(DEFAULT_BONUS.festDouble && DEFAULT_BONUS.daily.start === '21:00');
});

test('bonus status gives when it ends and when the next one starts', () => {
  const on = bonusStatus(ET('2026-12-01T02:30:00Z'), { daily });
  assert.equal(on.active, true);
  assert.equal(on.endsAt, ET('2026-12-01T03:00:00Z'));
  const off = bonusStatus(ET('2026-12-01T05:00:00Z'), { daily });
  assert.equal(off.active, false);
  assert.equal(off.nextStart, ET('2026-12-02T02:00:00Z'));
});

test('aggregate and buildQueue use each gift\'s multiplier, and later 2x fixes', () => {
  const events = [
    { type: 'start' },
    { type: 'gift', userId: 'a', nickname: 'A', coins: 1599, giftName: 'FEST Musician', mult: 2, why: 'fest' }, // 1
    { type: 'gift', userId: 'a', nickname: 'A', coins: 3000 }, // 2
    { type: 'gift', userId: 'b', nickname: 'B', coins: 15000, mult: 2, why: 'bonus' }, // 3
    { type: 'mult', ref: '2', mult: 2 }, // fix gift 2 to double
    { type: 'mult', ref: '3', mult: 1 }, // gift 3 back to normal
  ];
  const rows = aggregate(events);
  assert.equal(rows.find((r) => r.userId === 'a').entries, 2 + 6);
  assert.equal(rows.find((r) => r.userId === 'b').entries, 15);
  const q = buildQueue(events);
  assert.deepEqual(q.map((i) => [i.id, i.mult, i.why]), [['1', 2, 'fest'], ['2', 2, 'manual'], ['3', 1, null]]);
  // A slice of the log (as the server passes it) lines up through the offset.
  const sliced = aggregate([{ type: 'stop' }, ...events].slice(1), new Set(), 1);
  assert.equal(sliced.find((r) => r.userId === 'a').entries, 2 + 3, 'offset shifts which gift the fix points at');
  const old = aggregate([{ type: 'gift', userId: 'z', coins: 2000 }]);
  assert.equal(old[0].entries, 2, 'gifts logged before this change stay 1x');
});

test('pickEnding follows the 1/2/3/4/5/5 out of 20 odds', async () => {
  const { pickEnding, ENDINGS } = await import('../server/logic.js');
  assert.equal(ENDINGS.reduce((s, e) => s + e.weight, 0), 20);
  // Walk every slot of the 20 exactly once: counts must equal the weights.
  const counts = {};
  for (let i = 0; i < 20; i++) { const e = pickEnding(() => (i + 0.5) / 20); counts[e.id] = (counts[e.id] ?? 0) + 1; }
  for (const e of ENDINGS) assert.equal(counts[e.id], e.weight, e.id);
  assert.equal(pickEnding(() => 0).id, 'escaped-together');
  assert.equal(pickEnding(() => 0.999999).id, 'executed');
});
