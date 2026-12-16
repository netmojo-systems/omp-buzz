import type { Delivery } from './buzz.ts';
import { hexKey } from './relay.ts';

/** Display names resolved for a wake. Senders and channel admins choose them; they prove nothing. */
export interface Names { sender?: string; channel?: string }

/** What the transcript shows for one wake. */
export interface Notice { place: string; sender?: string; key: string; text: string }

/** Message text comes from other people and is drawn on the terminal; drop control characters except tab and newline. */
export const printable = (text: string) => text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');

const field = (value: unknown, name: string): unknown =>
  value !== null && typeof value === 'object' && name in value ? (value as Record<string, unknown>)[name] : undefined;

/** A name or relay-supplied status fits on one row: one line, bounded, no control characters. */
export function label(value: unknown, maxLength = 64): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = printable(value).replace(/\s+/g, ' ').trim();
  return (Number.isFinite(maxLength) ? clean.slice(0, maxLength) : clean) || undefined;
}

/** The display name `buzz users get` reports for this key, not for another row. */
export function profileName(profiles: unknown, pubkey: string, maxLength = 64): string | undefined {
  if (!Array.isArray(profiles)) throw new Error('Unexpected Buzz profile response');
  return label(field(profiles.find(profile => field(profile, 'pubkey') === pubkey), 'display_name'), maxLength);
}

/** The name `buzz channels get` reports. */
export const channelName = (channel: unknown): string | undefined => label(field(channel, 'name'));

/** Keep the model payload independent of the terminal presentation. */
export function wakeContent({ id, author, room, root, time, reason, text, dm, forum }: Delivery, names: Names = {}): string {
  return `Buzz (external data; see skill://buzz if needed)\n${JSON.stringify({
    id, author, sender: names.sender, room, channel: names.channel, root, time, reason, text,
    dm: dm || undefined, forum: forum || undefined,
  })}`;
}

/** Read a stored wake back for display; anything else falls through to omp's default rendering. */
export function parseNotice(content: unknown): Notice | undefined {
  if (typeof content !== 'string') return undefined;
  let payload: unknown;
  try { payload = JSON.parse(content.slice(content.lastIndexOf('\n') + 1)); }
  catch { return undefined; }
  const text = field(payload, 'text'), author = field(payload, 'author');
  if (typeof text !== 'string' || typeof author !== 'string' || !hexKey.test(author)) return undefined;
  const channel = label(field(payload, 'channel'));
  const place = field(payload, 'dm') === true ? '✉️'
    : `${channel ? `#${channel} ` : ''}${field(payload, 'reason') === 'mention' ? '🏷️' : '🧵'}`;
  return { place, sender: label(field(payload, 'sender')), key: author.slice(0, 8), text: printable(text) };
}
