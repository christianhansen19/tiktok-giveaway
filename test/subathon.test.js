// Subathon timer: rates, pause/resume, cap and ending (pure logic), then the live API.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_RATES, applicable, fmtDuration, reduce, secondsFor } from '../server/subathon.js';

const MIN = 60_000;

test('rates', () => {
  // TikTok Universe (44,999 coins) is about 3 hours
  assert.equal(Math.round(secondsFor({ platform: 'tiktok', coins: 44999 })), 10800);
  assert.equal(secondsFor({ platform: 'tiktok', coins: 1 }), 0.24);
  assert.equal(secondsFor({ platform: 'twitch', kind: 'sub', tier: 1 }), 300);
  assert.equal(secondsFor({ platform: 'twitch', kind: 'sub', tier: 2 }), 600);
  assert.equal(secondsFor({ platform: 'twitch', kind: 'sub', tier: 3 }), 1500);
  assert.equal(secondsFor({ platform: 'twitch', kind: 'bits', bits: 250 }), 150);
  assert.equal(secondsFor({ platform: 'tiktok', coins: 500 }, { ...DEFAULT_RATES, tiktokCoinsPerMinute: 100 }), 300);
  assert.equal(fmtDuration(3 * 3600e3), '3:00:00');
  assert.equal(fmtDuration(5 * MIN), '5:00');
});

test('start, add, pause, resume, end', () => {
  const log = [{ type: 'sub_start', ts: 0, minutes: 60 }];
  assert.equal(reduce(log, 10 * MIN).remainingMs, 50 * MIN);
  log.push({ type: 'sub_add', ts: 10 * MIN, ms: 5 * MIN, platform: 'twitch', kind: 'sub', count: 1 });
  assert.equal(reduce(log, 10 * MIN).remainingMs, 55 * MIN);
  log.push({ type: 'sub_pause', ts: 20 * MIN });
  const p = reduce(log, 90 * MIN);
  assert.equal(p.status, 'paused');
  assert.equal(p.remainingMs, 45 * MIN, 'frozen while paused');
  assert.equal(p.runMs, 20 * MIN);
  log.push({ type: 'sub_add', ts: 30 * MIN, ms: 2 * MIN, platform: 'tiktok', coins: 500 }); // adds while paused too
  log.push({ type: 'sub_resume', ts: 100 * MIN });
  const r = reduce(log, 110 * MIN);
  assert.equal(r.status, 'running');
  assert.equal(r.remainingMs, 37 * MIN);
  assert.equal(r.endsAt, 147 * MIN);
  assert.deepEqual([r.totals.twitchSubs, r.totals.tiktokCoins, r.totals.addedMs], [1, 500, 7 * MIN]);
  const done = reduce(log, 200 * MIN);
  assert.equal(done.status, 'ended');
  assert.equal(done.endedAt, 147 * MIN);
  assert.equal(applicable(done, MIN), null, 'gifts after the end add nothing');
  log.push({ type: 'sub_add', ts: 150 * MIN, ms: 60 * MIN });
  assert.equal(reduce(log, 150 * MIN).status, 'ended', 'a late add cannot revive it');
  assert.equal(applicable(reduce([], 0), MIN), null, 'not started: nothing adds');
});

test('end button and removing time', () => {
  const log = [{ type: 'sub_start', ts: 0, minutes: 10 }, { type: 'sub_add', ts: MIN, ms: -20 * MIN }];
  assert.equal(reduce(log, MIN).status, 'ended', 'removing more than is left ends it');
  const st = reduce([{ type: 'sub_start', ts: 0, minutes: 10 }], 2 * MIN);
  assert.equal(applicable(st, -20 * MIN).ms, -8 * MIN, 'never removes more than is left');
  const e = reduce([{ type: 'sub_start', ts: 0, minutes: 10 }, { type: 'sub_end', ts: 2 * MIN }], 3 * MIN);
  assert.deepEqual([e.status, e.remainingMs, e.endedAt], ['ended', 0, 2 * MIN]);
});

test('cap drops time beyond the max length', () => {
  const log = [{ type: 'sub_settings', ts: 0, capMs: 120 * MIN }, { type: 'sub_start', ts: 0, minutes: 60 }];
  const st = reduce(log, 30 * MIN); // 30 run + 30 left = 60 of 120
  assert.deepEqual(applicable(st, 20 * MIN), { ms: 20 * MIN, capped: false });
  assert.deepEqual(applicable(st, 90 * MIN), { ms: 60 * MIN, capped: true });
  log.push({ type: 'sub_add', ts: 30 * MIN, ms: 60 * MIN });
  assert.deepEqual(applicable(reduce(log, 40 * MIN), MIN), { ms: 0, capped: true });
});

test('a restart wipes the totals', () => {
  const log = [{ type: 'sub_start', ts: 0, minutes: 1 }, { type: 'sub_add', ts: 0, ms: MIN, platform: 'tiktok', coins: 250 }, { type: 'sub_start', ts: 5 * MIN, minutes: 30 }];
  const s = reduce(log, 5 * MIN);
  assert.equal(s.totals.tiktokCoins, 0);
  assert.equal(s.remainingMs, 30 * MIN);
});

// ---- live server ----
const TOKEN = 'sub-token';
const port = 4300 + Math.floor(Math.random() * 400);
const base = `http://localhost:${port}`;
const admin = (action, body, token = TOKEN) => fetch(`${base}/admin/${action}`, {
  method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}),
});
async function boot(dir) {
  const child = spawn(process.execPath, ['server/index.js'], {
    env: { ...process.env, PORT: String(port), ADMIN_TOKEN: TOKEN, DATA_DIR: dir, TIKTOK_USERNAME: '', TWITCH_CHANNEL: '' }, stdio: 'ignore',
  });
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${base}/health`)).ok) return child; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
}
async function openStream() {
  const ctl = new AbortController();
  const res = await fetch(`${base}/overlay/stream`, { signal: ctl.signal });
  const ev = { subathon: [], timeadd: [] };
  let buf = '';
  const reader = res.body.getReader();
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += new TextDecoder().decode(value);
        let i;
        while ((i = buf.indexOf('\n\n')) !== -1) {
          const frame = buf.slice(0, i); buf = buf.slice(i + 2);
          const name = frame.split('\n').find((l) => l.startsWith('event: '))?.slice(7);
          const data = frame.split('\n').find((l) => l.startsWith('data: '));
          if (data && ev[name]) ev[name].push(JSON.parse(data.slice(6)));
        }
      }
    } catch {}
  })();
  const waitFor = async (name, n, ms = 2000) => {
    const t0 = Date.now();
    while (ev[name].length < n && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 25));
    return ev[name];
  };
  return { ev, waitFor, close: () => ctl.abort() };
}

test('subathon API and overlay stream', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subathon-'));
  let child = await boot(dir);
  t.after(() => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  const s = await openStream();
  t.after(() => s.close());

  await t.test('the stream sends the timer state on connect', async () => {
    const got = await s.waitFor('subathon', 1);
    assert.equal(got[0].status, 'idle');
    assert.equal(got[0].rates.tiktokCoinsPerMinute, 250);
  });

  await t.test('admin controls need the password', async () => {
    assert.equal((await admin('subathon-start', { minutes: 60 }, 'wrong')).status, 401);
    assert.equal((await admin('subathon-add', { seconds: 60 })).status, 409, 'cannot add before it starts');
  });

  await t.test('start, add, pause, resume', async () => {
    const st = await (await admin('subathon-start', { minutes: 60 })).json();
    assert.equal(st.status, 'running');
    assert.ok(st.remainingMs > 59.9 * MIN);
    assert.equal((await admin('subathon-start', { minutes: 60 })).status, 409, 'no accidental restart');
    const a = await (await admin('subathon-add', { seconds: 300, note: 'missed sub', announce: true })).json();
    assert.equal(a.applied, 5 * MIN);
    assert.ok(a.remainingMs > 64.9 * MIN);
    const adds = await s.waitFor('timeadd', 1);
    assert.deepEqual([adds[0].kind, adds[0].ms, adds[0].nickname], ['manual', 5 * MIN, 'missed sub']);
    const p = await (await admin('subathon-pause')).json();
    assert.equal(p.status, 'paused');
    assert.equal((await (await admin('subathon-resume')).json()).status, 'running');
    const pub = await (await fetch(`${base}/subathon/state`)).json();
    assert.equal(pub.status, 'running');
    assert.ok(s.ev.subathon.length >= 5, 'every change is pushed to overlays');
  });

  await t.test('test popups never touch the timer', async () => {
    const before = (await (await fetch(`${base}/subathon/state`)).json()).totals.addedMs;
    await admin('subathon-test', { platform: 'tiktok', big: true });
    const adds = await s.waitFor('timeadd', 2);
    assert.deepEqual([adds[1].kind, adds[1].what, Math.round(adds[1].ms / 1000)], ['test', 'TikTok Universe', 10800]);
    assert.equal((await (await fetch(`${base}/subathon/state`)).json()).totals.addedMs, before);
    const recent = await (await fetch(`${base}/overlay/recent?since=0`)).json();
    assert.equal(recent.timeadds.length, 2);
    assert.equal(recent.subathon.status, 'running');
  });

  await t.test('rates and cap are saved and validated', async () => {
    assert.equal((await admin('subathon-settings', { capHours: -1 })).status, 400);
    const r = await (await admin('subathon-settings', { rates: { tiktokCoinsPerMinute: 200 }, capHours: 1.05 })).json();
    assert.equal(r.rates.tiktokCoinsPerMinute, 200);
    assert.equal(r.rates.tier1Minutes, 5, 'untouched rates keep their values');
    const a = await (await admin('subathon-add', { seconds: 3600 })).json();
    assert.ok(a.capped && a.applied < 3 * MIN, 'capped at the max length');
  });

  await t.test('history lists the changes of this timer, newest first', async () => {
    const h = await (await admin('subathon-history')).json();
    assert.ok(h.items.length >= 2);
    assert.equal(h.items.at(-1).nickname, 'missed sub');
    assert.equal(h.items.at(-1).ms, 5 * MIN);
    assert.ok(h.items[0].ts >= h.items.at(-1).ts);
    assert.ok(h.items.every((i) => i.platform === 'manual'), 'test popups are not in the history');
    assert.equal((await admin('subathon-history', {}, 'wrong')).status, 401);
  });

  await t.test('the timer survives a restart', async () => {
    const before = await (await fetch(`${base}/subathon/state`)).json();
    child.kill();
    await new Promise((r) => setTimeout(r, 200));
    child = await boot(dir);
    const after = await (await fetch(`${base}/subathon/state`)).json();
    assert.equal(after.status, 'running');
    assert.equal(after.endsAt, before.endsAt);
    assert.equal(after.rates.tiktokCoinsPerMinute, 200);
    const end = await (await admin('subathon-end')).json();
    assert.equal(end.status, 'ended');
  });
});
