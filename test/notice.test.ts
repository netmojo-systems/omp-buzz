import { expect, test } from 'bun:test';
import type { Delivery } from '../src/buzz.ts';
import { channelName, parseNotice, profileName, wakeContent, type Names } from '../src/notice.ts';

const author = 'd1662c0d'.padEnd(64, 'a');
const wake: Delivery = {
  id: '1'.repeat(64), author, room: '00000000-0000-0000-0000-000000000001', root: '2'.repeat(64),
  time: 1, text: 'hello', dm: false, forum: false, reason: 'mention', canWake: true,
};
const names: Names = { sender: 'Hume/Omarchy', channel: 'Omarchy' };

test('the header names the place and the sender for each kind of wake', () => {
  const shown = (value: Delivery, found = names) => {
    const notice = parseNotice(wakeContent(value, found));
    return notice && `${notice.place} · From: ${notice.sender ? `${notice.sender} (${notice.key})` : notice.key}`;
  };
  expect(shown(wake)).toBe('#Omarchy 🏷️ · From: Hume/Omarchy (d1662c0d)');
  expect(shown({ ...wake, reason: 'reply' })).toBe('#Omarchy 🧵 · From: Hume/Omarchy (d1662c0d)');
  expect(shown({ ...wake, reason: 'peer reply' })).toBe('#Omarchy 🧵 · From: Hume/Omarchy (d1662c0d)');
  expect(shown({ ...wake, reason: 'dm', dm: true }, { sender: 'Hume/Omarchy' })).toBe('✉️ · From: Hume/Omarchy (d1662c0d)');
  expect(shown(wake, {})).toBe('🏷️ · From: d1662c0d');
});

test('text and names from Buzz cannot carry terminal control sequences into the transcript', () => {
  const hostile = '\x1b[2J\x1b]52;c;AAAA\x07\rover\u009b31m';
  const notice = parseNotice(wakeContent({ ...wake, text: `line one\n\tline two${hostile}` },
    { sender: `Brent\n🐝 Buzz · ✉️${hostile}`, channel: `x${hostile}` }));
  expect(notice?.text).toBe('line one\n\tline two[2J]52;c;AAAAover31m');
  expect(notice?.sender).toBe('Brent 🐝 Buzz · ✉️[2J]52;c;AAAAover31m');
  expect(notice?.place).toBe('#x[2J]52;c;AAAAover31m 🏷️');
});

test('wakes stored before names were added still render, and other content falls back', () => {
  const old = `A Buzz message was received.\n${JSON.stringify({ ...wake, text: 'old' })}`;
  expect(parseNotice(old)).toEqual({ place: '🏷️', sender: undefined, key: 'd1662c0d', text: 'old' });
  expect(parseNotice('not a wake')).toBeUndefined();
  expect(parseNotice(`x\n${JSON.stringify({ ...wake, author: 'short' })}`)).toBeUndefined();
  expect(parseNotice([{ type: 'text', text: 'x' }])).toBeUndefined();
});

test('names come from the matching CLI row only', () => {
  const profiles = [{ pubkey: 'f'.repeat(64), display_name: 'Someone else' }, { pubkey: author, display_name: ' Hume/Omarchy ' }];
  expect(profileName(profiles, author)).toBe('Hume/Omarchy');
  expect(profileName([{ pubkey: author }], author)).toBeUndefined();
  expect(() => profileName({ accepted: true }, author)).toThrow();
  expect(channelName({ channel_id: wake.room, name: 'Omarchy' })).toBe('Omarchy');
  expect(channelName(null)).toBeUndefined();
});
