// Subathon timer: pure logic, no I/O. The server keeps an append-only log of sub_* events
// (data/subathon.jsonl) and rebuilds the timer from it, the same way the giveaway does.
//
// Events:
//   sub_start    {ts, minutes}          start (or restart) the timer at this length
//   sub_pause    {ts}                   freeze the countdown
//   sub_resume   {ts}                   continue it
//   sub_add      {ts, ms, ...}          add (or, negative, remove) time. `ms` is the time actually
//                                       applied, decided when it was logged (cap included), so
//                                       changing rates or the cap later never rewrites the past.
//   sub_settings {ts, rates, capMs}     rates for new gifts, and the maximum total length (0 = none)
//   sub_end      {ts}                   stop it for good (until the next start)

export const DEFAULT_RATES = {
  tiktokCoinsPerMinute: 250, // TikTok Universe (44,999 coins) ≈ +3 hours
  tier1Minutes: 5, // also Prime
  tier2Minutes: 10,
  tier3Minutes: 25,
  bitsPerMinute: 100,
};

const num = (v, fb, min = 0, max = 1e9) => (Number.isFinite(Number(v)) && Number(v) >= min && Number(v) <= max ? Number(v) : fb);
export function cleanRates(r = {}, base = DEFAULT_RATES) {
  return {
    tiktokCoinsPerMinute: num(r.tiktokCoinsPerMinute, base.tiktokCoinsPerMinute, 1, 1e7),
    tier1Minutes: num(r.tier1Minutes, base.tier1Minutes, 0, 1440),
    tier2Minutes: num(r.tier2Minutes, base.tier2Minutes, 0, 1440),
    tier3Minutes: num(r.tier3Minutes, base.tier3Minutes, 0, 1440),
    bitsPerMinute: num(r.bitsPerMinute, base.bitsPerMinute, 1, 1e7),
  };
}

// Seconds a gift is worth at these rates (unrounded; the timer is exact to the millisecond).
//   {platform:'tiktok', coins}  {platform:'twitch', kind:'sub', tier:1|2|3, count}  {platform:'twitch', kind:'bits', bits}
export function secondsFor(g, rates = DEFAULT_RATES) {
  if (g.platform === 'tiktok') return Math.max(0, Number(g.coins) || 0) * 60 / rates.tiktokCoinsPerMinute;
  if (g.kind === 'sub') {
    const per = g.tier === 3 ? rates.tier3Minutes : g.tier === 2 ? rates.tier2Minutes : rates.tier1Minutes;
    return per * 60 * Math.max(1, Number(g.count) || 1);
  }
  if (g.kind === 'bits') return Math.max(0, Number(g.bits) || 0) * 60 / rates.bitsPerMinute;
  return 0;
}

// Rebuild the timer as of `now`.
export function reduce(log, now = Date.now()) {
  const s = {
    status: 'idle', startedAt: null, endsAt: null, remainingMs: 0, endedAt: null,
    runMsBefore: 0, segStart: null, // time run in earlier (pre-pause) segments; start of the current one
    rates: { ...DEFAULT_RATES }, capMs: 0,
    totals: { addedMs: 0, tiktokCoins: 0, twitchSubs: 0, twitchBits: 0, adds: 0 },
  };
  // A running timer that reached zero before `ts` has ended (at its own end time).
  const settle = (ts) => {
    if (s.status === 'running' && s.endsAt <= ts) {
      s.runMsBefore += s.endsAt - s.segStart;
      s.status = 'ended'; s.endedAt = s.endsAt; s.remainingMs = 0; s.segStart = null;
    }
  };
  for (const e of log) {
    settle(e.ts);
    if (e.type === 'sub_settings') {
      s.rates = cleanRates(e.rates ?? {}, s.rates);
      if (Number.isFinite(e.capMs)) s.capMs = Math.max(0, e.capMs);
    } else if (e.type === 'sub_start') {
      const ms = Math.max(0, Number(e.minutes) || 0) * 60_000;
      Object.assign(s, { status: 'running', startedAt: e.ts, endsAt: e.ts + ms, remainingMs: ms, endedAt: null, runMsBefore: 0, segStart: e.ts });
      s.totals = { addedMs: 0, tiktokCoins: 0, twitchSubs: 0, twitchBits: 0, adds: 0 };
    } else if (e.type === 'sub_pause' && s.status === 'running') {
      s.remainingMs = s.endsAt - e.ts; s.runMsBefore += e.ts - s.segStart; s.segStart = null; s.endsAt = null; s.status = 'paused';
    } else if (e.type === 'sub_resume' && s.status === 'paused') {
      s.segStart = e.ts; s.endsAt = e.ts + s.remainingMs; s.status = 'running';
    } else if (e.type === 'sub_end' && (s.status === 'running' || s.status === 'paused')) {
      if (s.status === 'running') s.runMsBefore += e.ts - s.segStart;
      Object.assign(s, { status: 'ended', endedAt: e.ts, remainingMs: 0, endsAt: null, segStart: null });
    } else if (e.type === 'sub_add' && (s.status === 'running' || s.status === 'paused')) {
      const ms = Number(e.ms) || 0;
      if (s.status === 'running') s.endsAt = Math.max(e.ts, s.endsAt + ms);
      else s.remainingMs = Math.max(0, s.remainingMs + ms);
      s.totals.addedMs += ms;
      s.totals.adds++;
      if (e.platform === 'tiktok') s.totals.tiktokCoins += Number(e.coins) || 0;
      if (e.kind === 'sub') s.totals.twitchSubs += Number(e.count) || 1;
      if (e.kind === 'bits') s.totals.twitchBits += Number(e.bits) || 0;
      settle(e.ts); // removing time can end it on the spot
    }
  }
  settle(now);
  if (s.status === 'running') s.remainingMs = s.endsAt - now;
  const runMs = s.runMsBefore + (s.status === 'running' ? now - s.segStart : 0);
  return {
    status: s.status, startedAt: s.startedAt, endsAt: s.status === 'running' ? s.endsAt : null,
    remainingMs: Math.max(0, s.remainingMs), endedAt: s.endedAt, runMs, capMs: s.capMs, rates: s.rates, totals: s.totals,
  };
}

// How much of `ms` can be added right now. Over the cap, the extra is dropped.
// Returns null when the timer isn't counting (idle or ended): gifts then add nothing.
export function applicable(state, ms) {
  if (state.status !== 'running' && state.status !== 'paused') return null;
  if (ms <= 0) return { ms: Math.max(ms, -state.remainingMs), capped: false };
  if (!state.capMs) return { ms, capped: false };
  const room = Math.max(0, state.capMs - state.runMs - state.remainingMs);
  return room >= ms ? { ms, capped: false } : { ms: room, capped: true };
}

// "3:00:00", "5:00", "0:42"
export function fmtDuration(ms) {
  const t = Math.round(Math.abs(ms) / 1000);
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = t % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(sec)}` : `${m}:${p(sec)}`;
}
