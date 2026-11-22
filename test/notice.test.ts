import { expect, test } from 'bun:test';
import type { Delivery } from '../src/buzz.ts';
import { channelName, parseNotice, profileName, wakeContent, type Names } from '../src/notice.ts';

const author = '1234abcd'.padEnd(64, 'a');
const wake: Delivery = {
  id: '1'.repeat(64), author, room: '00000000-0000-0000-0000-000000000001', root: '2'.repeat(64),
  time: 1, text: 'hello', dm: false, forum: false, reason: 'mention', canWake: true,
};
const names: Names = { sender: 'Example Reviewer', channel: 'dev-review' };

test('the header names the place and the sender for each kind of wake', () => {
  const shown = (value: Delivery, found = names) => {
    const notice = parseNotice(wakeContent(value, found));
    return notice && `${notice.place} · From: ${notice.sender ? `${notice.sender} (${notice.key})` : notice.key}`;
  };
  expect(shown(wake)).toBe('#dev-review 🏷️ · From: Example Reviewer (1234abcd)');
  expect(shown({ ...wake, reason: 'reply' })).toBe('#dev-review 🧵 · From: Example Reviewer (1234abcd)');
  expect(shown({ ...wake, reason: 'peer reply' })).toBe('#dev-review 🧵 · From: Example Reviewer (1234abcd)');
  expect(shown({ ...wake, reason: 'dm', dm: true }, { sender: 'Example Reviewer' })).toBe('✉️ · From: Example Reviewer (1234abcd)');
  expect(shown(wake, {})).toBe('🏷️ · From: 1234abcd');
});

test('text and names from Buzz cannot carry terminal control sequences into the transcript', () => {
  const hostile = '\x1b[2J\x1b]52;c;AAAA\x07\rover\u009b31m';
  const notice = parseNotice(wakeContent({ ...wake, text: `line one\n\tline two${hostile}` },
    { sender: `Example Reviewer\n🐝 Buzz · ✉️${hostile}`, channel: `x${hostile}` }));
  expect(notice?.text).toBe('line one\n\tline two[2J]52;c;AAAAover31m');
  expect(notice?.sender).toBe('Example Reviewer 🐝 Buzz · ✉️[2J]52;c;AAAAover31m');
  expect(notice?.place).toBe('#x[2J]52;c;AAAAover31m 🏷️');
});

test('wakes stored before names were added still render, and other content falls back', () => {
  const old = `A Buzz message was received.\n${JSON.stringify({ ...wake, text: 'old' })}`;
  expect(parseNotice(old)).toEqual({ place: '🏷️', sender: undefined, key: '1234abcd', text: 'old' });
  expect(parseNotice('not a wake')).toBeUndefined();
  expect(parseNotice(`x\n${JSON.stringify({ ...wake, author: 'short' })}`)).toBeUndefined();
  expect(parseNotice([{ type: 'text', text: 'x' }])).toBeUndefined();
});

test('names come from the matching CLI row only', () => {
  const profiles = [{ pubkey: 'f'.repeat(64), display_name: 'Someone else' }, { pubkey: author, display_name: ' Example Reviewer ' }];
  expect(profileName(profiles, author)).toBe('Example Reviewer');
  expect(profileName([{ pubkey: author }], author)).toBeUndefined();
  expect(() => profileName({ accepted: true }, author)).toThrow();
  expect(channelName({ channel_id: wake.room, name: 'dev-review' })).toBe('dev-review');
  expect(channelName(null)).toBeUndefined();
});
