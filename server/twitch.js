// Read-only Twitch chat connection: subs, gift subs and bits for the subathon timer.
// Joins anonymously (justinfan), so no Twitch app, login or token is needed.
import tls from 'node:tls';

// IRCv3 tag values escape these characters.
const unescapeTag = (v) => v.replace(/\\(.)/g, (_, c) => ({ s: ' ', ':': ';', '\\': '\\', r: '\r', n: '\n' }[c] ?? c));

export function parseTags(raw) {
  const tags = {};
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i === -1) tags[part] = '';
    else tags[part.slice(0, i)] = unescapeTag(part.slice(i + 1));
  }
  return tags;
}

const TIER = { 1000: 1, 2000: 2, 3000: 3, Prime: 1 };
// msg-ids that mean someone just paid for a sub. 'submysterygift' (the "X gifted 5 subs" summary)
// is left out on purpose: Twitch also sends one 'subgift' per sub, so counting both would double.
// 'giftpaidupgrade' (continuing a gifted sub) brings no new money and is left out too.
const SUB_IDS = new Set(['sub', 'resub', 'subgift', 'anonsubgift', 'primepaidupgrade']);

// One raw IRC line → a timer event, a control message, or null.
//   {kind:'sub', tier, count:1, user, gift:bool, recipient, id}
//   {kind:'bits', bits, user, id}
//   {kind:'ping', payload}   {kind:'reconnect'}
export function parseLine(line) {
  if (!line) return null;
  let rest = line;
  let tags = {};
  if (rest.startsWith('@')) {
    const sp = rest.indexOf(' ');
    tags = parseTags(rest.slice(1, sp));
    rest = rest.slice(sp + 1);
  }
  if (rest.startsWith('PING')) return { kind: 'ping', payload: rest.slice(5) };
  let prefix = '';
  if (rest.startsWith(':')) { const sp = rest.indexOf(' '); prefix = rest.slice(1, sp); rest = rest.slice(sp + 1); }
  const command = rest.split(' ', 1)[0];
  if (command === 'RECONNECT') return { kind: 'reconnect' };
  const login = tags.login || prefix.split('!')[0] || '';
  const user = tags['display-name'] || login || 'Someone';
  if (command === 'USERNOTICE') {
    const id = tags['msg-id'];
    if (!SUB_IDS.has(id)) return null;
    const tier = TIER[tags['msg-param-sub-plan']] ?? 1;
    const gift = id === 'subgift' || id === 'anonsubgift';
    return {
      kind: 'sub', tier, count: 1, gift, prime: tags['msg-param-sub-plan'] === 'Prime',
      user: id === 'anonsubgift' ? 'Anonymous' : user,
      recipient: gift ? tags['msg-param-recipient-display-name'] || tags['msg-param-recipient-user-name'] || null : null,
      id: tags.id || null,
    };
  }
  if (command === 'PRIVMSG' && tags.bits) {
    const bits = Number(tags.bits);
    if (!(bits > 0)) return null;
    return { kind: 'bits', bits, user, id: tags.id || null };
  }
  return null;
}

// Keeps a connection open to #channel and calls onEvent(sub|bits) for each new one.
// Returns a status object (shown on the admin page).
export function startTwitch({ channel, onEvent, log = console.log }) {
  const chan = String(channel).replace(/^#/, '').toLowerCase();
  const status = { channel: chan, connected: false, connectedSince: 0, lastEventAt: 0, lastError: null };
  const seen = new Set();
  let sock = null;
  let backoff = 2_000;
  let lastLineAt = 0;

  const connect = () => {
    const s = tls.connect({ host: 'irc.chat.twitch.tv', port: 6697, servername: 'irc.chat.twitch.tv' });
    sock = s;
    let buf = '';
    s.setEncoding('utf8');
    s.on('secureConnect', () => {
      s.write('CAP REQ :twitch.tv/tags twitch.tv/commands\r\n');
      s.write(`NICK justinfan${10000 + Math.floor(Math.random() * 80000)}\r\n`);
      s.write(`JOIN #${chan}\r\n`);
      lastLineAt = Date.now();
    });
    s.on('data', (chunk) => {
      if (s !== sock) return;
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\r\n')) !== -1) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        lastLineAt = Date.now();
        if (/ 366 /.test(line) && !status.connected) { // end of NAMES = joined
          status.connected = true; status.connectedSince = Date.now(); status.lastError = null; backoff = 2_000;
          log(`Connected to Twitch chat #${chan}`);
        }
        let ev;
        try { ev = parseLine(line); } catch { ev = null; }
        if (!ev) continue;
        if (ev.kind === 'ping') { s.write(`PONG ${ev.payload}\r\n`); continue; }
        if (ev.kind === 'reconnect') { s.destroy(); continue; }
        if (ev.id) {
          if (seen.has(ev.id)) continue;
          seen.add(ev.id);
          if (seen.size > 5000) seen.delete(seen.values().next().value);
        }
        status.lastEventAt = Date.now();
        try { onEvent(ev); } catch (err) { log(`Twitch handler failed: ${String(err?.message ?? err).slice(0, 120)}`); }
      }
    });
    const drop = (why) => {
      if (s !== sock) return;
      sock = null;
      status.connected = false;
      if (why) status.lastError = why;
      const ms = backoff;
      backoff = Math.min(backoff * 2, 60_000);
      log(`Twitch chat ${why ?? 'closed'}; reconnecting in ${Math.round(ms / 1000)}s`);
      setTimeout(connect, ms);
    };
    s.on('error', (err) => drop(String(err?.message ?? err).slice(0, 120)));
    s.on('close', () => drop(null));
  };

  // Twitch pings about every 5 minutes; if nothing at all arrives for 7, the socket is dead.
  setInterval(() => {
    if (sock && Date.now() - lastLineAt > 7 * 60_000) { sock.destroy(); }
    else if (sock && status.connected) sock.write('PING :keepalive\r\n');
  }, 60_000).unref();

  connect();
  return status;
}
