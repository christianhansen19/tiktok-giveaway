// Double entries end to end: settings, manual 2x gifts, after-the-fact fixes, removal, lock after draw.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TOKEN = 'double-token';
const port = 4300 + Math.floor(Math.random() * 400);
const base = `http://localhost:${port}`;
const admin = (action, body, token = TOKEN) => fetch(`${base}/admin/${action}`, {
  method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}),
});
const j = async (r) => (await r).json();
const board = () => j(fetch(`${base}/leaderboard`));
const entriesOf = async (name) => (await board()).board.find((r) => r.nickname === name)?.entries ?? 0;

// "HH:MM" in Eastern time, `mins` from now.
const etClock = (mins) => new Date(Date.now() + mins * 60000).toLocaleTimeString('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

test('double entries', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'double-'));
  const child = spawn(process.execPath, ['server/index.js'], { env: { ...process.env, PORT: String(port), ADMIN_TOKEN: TOKEN, DATA_DIR: dir, TIKTOK_USERNAME: '' }, stdio: 'ignore' });
  t.after(() => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  for (let i = 0; i < 80; i++) { try { if ((await fetch(`${base}/health`)).ok) break; } catch {} await new Promise((r) => setTimeout(r, 100)); }

  await t.test('new endpoints need the password', async () => {
    for (const a of ['bonus', 'bonus-settings', 'set-mult']) assert.equal((await admin(a, {}, 'wrong')).status, 401, a);
  });

  await t.test('defaults: Fest gifts double, daily 9-10 PM Eastern until Dec 21; public feed shows bonus state', async () => {
    const b = await j(admin('bonus'));
    assert.equal(b.festDouble, true);
    assert.deepEqual(b.daily, { on: true, start: '21:00', end: '22:00', tz: 'America/New_York', untilDate: '2026-12-21' });
    const pub = (await board()).bonus;
    assert.equal(typeof pub.active, 'boolean');
    assert.ok('endsAt' in pub && 'nextStart' in pub);
    assert.equal('daily' in pub, false, 'settings stay private');
  });

  await t.test('settings: a window around now switches bonus on; bad input refused', async () => {
    let b = await j(admin('bonus-settings', { daily: { start: etClock(-2), end: etClock(3), untilDate: '' } }));
    assert.equal(b.active, true);
    assert.ok(b.endsAt > Date.now());
    assert.equal((await board()).bonus.active, true);
    b = await j(admin('bonus-settings', { daily: { start: etClock(10), end: etClock(20) } }));
    assert.equal(b.active, false);
    assert.ok(b.nextStart > Date.now());
    assert.equal((await admin('bonus-settings', { daily: { start: '10:00', end: '10:00' } })).status, 400);
    assert.equal((await admin('bonus-settings', { daily: { tz: 'Mars/Base' } })).status, 400);
    b = await j(admin('bonus-settings', { festDouble: false, daily: { on: false } }));
    assert.deepEqual([b.festDouble, b.daily.on, b.active], [false, false, false]);
    await admin('bonus-settings', { festDouble: true, daily: { on: true, start: '21:00', end: '22:00', untilDate: '2026-12-21' } });
  });

  await t.test('manual gifts: "counts double" gives 2x entries, never under 1,000 coins, ornament unchanged', async () => {
    await admin('start');
    await admin('adjust', { userId: 'a', nickname: 'Ava', coins: 1599, double: true });
    await admin('adjust', { userId: 'a', nickname: 'Ava', coins: 600, double: true });
    await admin('adjust', { userId: 'b', nickname: 'Ben', coins: 15000 });
    assert.equal(await entriesOf('Ava'), 2);
    assert.equal(await entriesOf('Ben'), 15);
    const d = await board();
    assert.deepEqual(d.ornamentTotals, { medium: 1, large: 1 });
    const h = await j(admin('history'));
    assert.deepEqual(h.items.map((i) => [i.nickname, i.mult, i.why, i.entries]), [['Ben', 1, null, 15], ['Ava', 2, 'manual', 2]]);
    assert.equal(h.locked, false);
  });

  await t.test('set-mult: make a gift 2x after the fact and back; odds update', async () => {
    const ben = (await j(admin('history'))).items.find((i) => i.nickname === 'Ben');
    let r = await j(admin('set-mult', { id: ben.id, mult: 2 }));
    assert.deepEqual([r.mult, r.why, r.entries], [2, 'manual', 30]);
    assert.equal(await entriesOf('Ben'), 30);
    assert.equal((await board()).totalEntries, 32);
    r = await j(admin('set-mult', { id: ben.id, mult: 1 }));
    assert.deepEqual([r.mult, r.entries], [1, 15]);
    assert.equal(await entriesOf('Ben'), 15);
    assert.equal((await admin('set-mult', { id: ben.id, mult: 3 })).status, 400);
    assert.equal((await admin('set-mult', { id: '99999', mult: 2 })).status, 404);
  });

  await t.test('removing a doubled gift takes back its doubled entries', async () => {
    await admin('adjust', { userId: 'c', nickname: 'Cal', coins: 5000, double: true });
    await admin('adjust', { userId: 'c', nickname: 'Cal', coins: 2000 });
    assert.equal(await entriesOf('Cal'), 12);
    await admin('adjust', { userId: 'c', nickname: 'Cal', coins: -2000 });
    assert.equal(await entriesOf('Cal'), 10, 'plain gift removed: -2');
    await admin('adjust', { userId: 'c', nickname: 'Cal', coins: -5000 });
    assert.equal(await entriesOf('Cal'), 0, 'doubled gift removed: -10');
  });

  await t.test('after a winner is drawn, 2x fixes are refused and hidden', async () => {
    await admin('stop');
    assert.equal((await admin('draw', { seed: 'x' })).status, 200);
    const h = await j(admin('history'));
    assert.equal(h.locked, true);
    assert.equal((await admin('set-mult', { id: h.items[0].id, mult: 2 })).status, 409);
  });

  await t.test('remove winner: no winner any more, entries unlock, draw again without a respin', async () => {
    const before = (await board()).winner.nickname;
    let r = await admin('remove-winner');
    assert.equal(r.status, 200);
    assert.equal((await r.json()).removed.nickname, before);
    const d = await board();
    assert.equal(d.winner, null);
    assert.equal(d.draws, 0);
    assert.equal((await admin('remove-winner')).status, 409, 'nothing left to remove');
    assert.equal((await admin('drawinfo')).status, 404);
    const h = await j(admin('history'));
    assert.equal(h.locked, false, 'Make 2x is back');
    assert.equal((await admin('set-mult', { id: h.items[0].id, mult: 2 })).status, 200);
    r = await j(admin('draw', { seed: 'y' }));
    assert.equal(r.respin, false);
    assert.equal(r.skipped, 0, 'a removed winner is not skipped: it is a fresh draw');
    assert.ok((await board()).winner);
  });
});
