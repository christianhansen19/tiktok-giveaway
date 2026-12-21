// Twitch chat lines (real IRC format) → timer events.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLine } from '../server/twitch.js';

const notice = (tags, msg = '') => `@${tags};id=${Math.random().toString(36).slice(2)} :tmi.twitch.tv USERNOTICE #oliviatheogtt${msg ? ` :${msg}` : ''}`;

test('subs', () => {
  const s = parseLine(notice('badge-info=;display-name=CoolFan;login=coolfan;msg-id=sub;msg-param-sub-plan=1000;system-msg=CoolFan\\ssubscribed\\sat\\sTier\\s1.'));
  assert.deepEqual([s.kind, s.tier, s.count, s.user, s.gift], ['sub', 1, 1, 'CoolFan', false]);
  assert.equal(parseLine(notice('display-name=A;login=a;msg-id=resub;msg-param-sub-plan=2000', 'love this stream')).tier, 2);
  const prime = parseLine(notice('display-name=P;login=p;msg-id=sub;msg-param-sub-plan=Prime'));
  assert.deepEqual([prime.tier, prime.prime], [1, true]);
  assert.equal(parseLine(notice('display-name=T3;login=t3;msg-id=sub;msg-param-sub-plan=3000')).tier, 3);
});

test('gift subs count once per sub, not the summary', () => {
  const g = parseLine(notice('display-name=Santa;login=santa;msg-id=subgift;msg-param-sub-plan=1000;msg-param-recipient-display-name=LuckyOne'));
  assert.deepEqual([g.kind, g.user, g.gift, g.recipient], ['sub', 'Santa', true, 'LuckyOne']);
  assert.equal(parseLine(notice('display-name=Santa;login=santa;msg-id=submysterygift;msg-param-mass-gift-count=5;msg-param-sub-plan=1000')), null);
  assert.equal(parseLine(notice('display-name=X;login=x;msg-id=giftpaidupgrade')), null);
  assert.equal(parseLine(notice('display-name=Y;login=y;msg-id=raid;msg-param-viewerCount=50')), null);
});

test('bits', () => {
  const b = parseLine('@badge-info=;bits=250;color=#FF0000;display-name=CheerQueen;id=abc-123;mod=0 :cheerqueen!cheerqueen@cheerqueen.tmi.twitch.tv PRIVMSG #oliviatheogtt :Cheer250 go olivia');
  assert.deepEqual([b.kind, b.bits, b.user, b.id], ['bits', 250, 'CheerQueen', 'abc-123']);
  assert.equal(parseLine('@display-name=Chatty;id=x :chatty!chatty@chatty.tmi.twitch.tv PRIVMSG #oliviatheogtt :hi'), null, 'plain chat is ignored');
});

test('control lines', () => {
  assert.deepEqual(parseLine('PING :tmi.twitch.tv'), { kind: 'ping', payload: ':tmi.twitch.tv' });
  assert.deepEqual(parseLine(':tmi.twitch.tv RECONNECT'), { kind: 'reconnect' });
  assert.equal(parseLine(':tmi.twitch.tv 001 justinfan123 :Welcome, GLHF!'), null);
  assert.equal(parseLine(''), null);
});
