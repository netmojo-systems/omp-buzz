import { afterEach, expect, test, setSystemTime } from 'bun:test';
import { EventEmitter, once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import { matchFilters } from 'nostr-tools/filter';
import type { Event, Filter } from 'nostr-tools';
import { Buzz, type Delivery } from '../src/buzz.ts';
import { seconds } from '../src/relay.ts';
import { replyInstruction } from '../src/index.ts';

const STREAM = '00000000-0000-0000-0000-000000000001';
const DM = '00000000-0000-0000-0000-000000000002';
const GROUP = '00000000-0000-0000-0000-000000000003';
const LATER = '00000000-0000-0000-0000-000000000004';

afterEach(() => setSystemTime());

test('auth, joined rooms, scoped watches, DMs, revocation and reconnect share the signed path', async () => {
  const relaySecret = generateSecretKey();
  const agent = generateSecretKey();
  const owner = generateSecretKey();
  const guest = generateSecretKey();
  const keys = [agent, owner, guest].map(getPublicKey);
  const [self, controller, third] = keys;
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');

  const changed = new EventEmitter();
  async function until(predicate: () => boolean, description: string) {
    const signal = AbortSignal.timeout(6000);
    try { while (!predicate()) await once(changed, 'change', { signal }); }
    catch (cause) { throw new Error(`Timed out: ${description}`, { cause }); }
  }
  const address = server.address();
  if (typeof address !== 'object' || !address) throw new Error('Test relay missing address');
  const url = new URL(`ws://127.0.0.1:${address.port}/`);
  const history: Event[] = [];
  const sockets = new Map<WebSocket, Map<string, Filter[]>>();
  let auths = 0;
  let caughtUp = 0;
  let watched = 0;
  server.on('connection', ws => {
    const subscriptions = new Map<string, Filter[]>();
    sockets.set(ws, subscriptions);
    const send = (frame: unknown[]) => ws.send(JSON.stringify(frame));
    ws.on('close', () => sockets.delete(ws));
    send(['AUTH', 'test challenge']);
    let authorized = false;
    ws.on('message', raw => {
      const [type, id, ...filters] = JSON.parse(raw.toString());
      if (type === 'AUTH') {
        authorized = verifyEvent(id) && id.pubkey === self && id.kind === 22242 &&
          id.tags.some((t: string[]) => t[0] === 'challenge' && t[1] === 'test challenge') &&
          id.tags.some((t: string[]) => t[0] === 'relay' && t[1] === url.href);
        if (authorized) auths++;
        send(['OK', id.id, authorized, '']);
      } else if (type === 'CLOSE') subscriptions.delete(id);
      else if (type === 'REQ' && authorized) {
        subscriptions.set(id, filters);
        for (const event of [...history].reverse()) if (matchFilters(filters, event)) send(['EVENT', id, event]);
        send(['EOSE', id]);
        if (filters.some((f: Filter) => f.kinds?.includes(9))) {
          if (filters.some((f: Filter) => f['#e'])) watched++;
          else caughtUp++;
        }
      }
      changed.emit('change');
    });
  });

  const emit = (event: Event) => {
    if (event.kind === 39002) {
      const old = history.findIndex(e => e.kind === 39002 && e.tags[0][1] === event.tags[0][1]);
      if (old >= 0) history.splice(old, 1);
    }
    history.push(event);
    for (const [ws, subscriptions] of sockets) for (const [id, filters] of subscriptions) {
      if (ws.readyState === WebSocket.OPEN && matchFilters(filters, event)) ws.send(JSON.stringify(['EVENT', id, event]));
    }
    return event;
  };
  const roster = (room: string, type: string, members: string[], at = seconds()) => emit(finalizeEvent({ kind: 39002, created_at: at, content: '',
    tags: [['d', room], ['t', type], ...members.map(key => ['p', key])] }, relaySecret));
  const chat = (secret: Uint8Array, room: string, content: string, tags: string[][] = [], at = seconds()) => emit(finalizeEvent({
    kind: 9, created_at: at, content, tags: [['h', room], ...tags],
  }, secret));
  roster(STREAM, 'stream', [self, controller]);
  roster(DM, 'dm', [self, controller]);
  roster(GROUP, 'dm', keys);
  chat(owner, STREAM, 'past', [['p', self]], seconds() - 60);

  const seen: Delivery[] = [];
  const removed: string[] = [];
  const status: string[] = [];
  const buzz = new Buzz({ url, secret: agent, self, owner: controller, relayKey: getPublicKey(relaySecret) }, {
    // Exercise the real paced REQ and reconnect timers while advancing
    // wall-clock event timestamps independently for multi-minute watches.
    later(fn, ms) { const id = setTimeout(fn, ms); return () => clearTimeout(id); },
  }, {
    delivery(value) {
      seen.push(value);
      if (value.canWake && value.reason === 'mention') buzz.autoWatch(value);
      changed.emit('change');
    },
    invalidated(room) { if (room) removed.push(room); changed.emit('change'); },
    status(message) { status.push(message); changed.emit('change'); },
  });
  buzz.start();
  try {
    await until(() => caughtUp >= 2, 'initial chat subscriptions');
    expect(auths).toBe(1);
    const root = chat(owner, STREAM, 'mention', [['p', self]]);
    await until(() => watched === 1, 'watch established from an authenticated mention');
    const replyTags = [['e', root.id, '', 'reply']];
    chat(owner, STREAM, 'plain reply', replyTags);
    chat(owner, STREAM, 'unrelated post');
    const invalid = finalizeEvent({ kind: 9, content: 'before alteration', created_at: seconds(),
      tags: [['h', STREAM], ['p', self]] }, owner);
    emit({ ...invalid, content: 'forged' });
    chat(owner, DM, 'one-to-one');
    chat(owner, GROUP, 'untagged group');
    chat(guest, GROUP, 'guest group mention', [['p', self]]);
    await until(() => seen.length >= 4, 'plain reply and DM delivery');
    expect(seen.map(e => [e.text, e.canWake])).toEqual([
      ['mention', true], ['plain reply', true], ['one-to-one', true], ['guest group mention', false],
    ]);

    for (const [ws, subs] of sockets) for (const [id, filters] of subs) {
      if (!filters.some(filter => filter['#e']?.includes(root.id))) continue;
      subs.delete(id);
      ws.send(JSON.stringify(['CLOSED', id, 'error: retryable test interruption']));
    }
    chat(owner, STREAM, 'during subscription close', replyTags);
    await until(() => seen.some(e => e.text === 'during subscription close'), 'watch subscription recovered independently');
    expect(auths).toBe(1);

    setSystemTime(new Date((root.created_at + 330) * 1000));
    chat(owner, STREAM, 'between windows', replyTags, seconds() - 1);
    chat(agent, STREAM, 'agent finally replied', replyTags);
    const nested = chat(owner, STREAM, 'after agent reply', [['e', root.id, '', 'root'], ['e', 'a'.repeat(64), '', 'reply']]);
    await until(() => seen.some(e => e.text === 'after agent reply'), 'watch opens again after a late agent post');
    const wake = seen.find(event => event.id === nested.id);
    if (!wake) throw new Error('Missing nested reply wake');
    expect(replyInstruction(wake)).toContain(`--reply-to ${root.id} --content -`);
    expect(seen.filter(e => /between windows|agent finally replied/.test(e.text))).toEqual([]);

    roster(DM, 'dm', keys);
    chat(owner, DM, 'untagged after DM grew');
    // The same subscription still carries explicit mentions after the roster changes.
    chat(owner, DM, 'tagged after DM grew', [['p', self]]);
    await until(() => seen.some(e => e.text === 'tagged after DM grew'), 'DM remains reachable after growing');
    expect(seen.some(e => e.text === 'untagged after DM grew')).toBe(false);
    roster(STREAM, 'stream', keys);
    chat(guest, STREAM, 'mention from a new channel member', [['p', self]]);
    await until(() => seen.some(e => e.text === 'mention from a new channel member' && !e.canWake), 'live channel roster catches new authors');

    for (const ws of sockets.keys()) ws.terminate();
    await until(() => !buzz.membershipReady, 'disconnect');
    const commonTime = seconds();
    chat(owner, STREAM, 'replay one', replyTags, commonTime);
    chat(owner, STREAM, 'replay two', replyTags, commonTime);
    await until(() => seen.some(e => e.text === 'replay one') && seen.some(e => e.text === 'replay two'), 'same-second reconnect catch-up');
    expect(seen.filter(e => e.text === 'plain reply')).toHaveLength(1);
    expect(seen.some(e => e.text === 'between windows')).toBe(false);

    const notice = (kind: number, room: string) => emit(finalizeEvent({ kind, created_at: seconds(), content: '',
      tags: [['h', room], ['p', self], ['t', 'stream']] }, relaySecret));
    notice(44100, LATER);
    roster(LATER, 'stream', keys);
    chat(owner, LATER, 'mention immediately after join', [['p', self]]);
    await until(() => seen.some(e => e.text === 'mention immediately after join'), 'new channel and join-race replay');
    const queued = seen.find(e => e.text === 'mention immediately after join');
    if (!queued) throw new Error('Missing queued delivery');
    expect(buzz.eligible(queued)).toBe(true);
    roster(LATER, 'stream', [controller, third], seconds() + 1);
    notice(44101, LATER);
    await until(() => removed.includes(LATER), 'membership revocation');
    expect(buzz.eligible(queued)).toBe(false);
    expect(status).toContain('connected');
  } finally {
    buzz.close();
    for (const ws of sockets.keys()) ws.terminate();
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
}, 15_000);
