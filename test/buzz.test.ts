import { afterEach, expect, test, setSystemTime } from 'bun:test';
import { EventEmitter, once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import { matchFilters } from 'nostr-tools/filter';
import type { Event, Filter } from 'nostr-tools';
import { Buzz, type Delivery } from '../src/buzz.ts';
import { seconds } from '../src/relay.ts';
import { wakeContent } from '../src/notice.ts';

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
  const outsider = generateSecretKey();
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
  let dropAnchorLookup = false;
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
        if (dropAnchorLookup && filters.some((f: Filter) => f.ids)) { ws.terminate(); return; }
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
  const expired: string[] = [];
  let pauseDelivery = false;
  const buzz = new Buzz({ url, secret: agent, self, owner: controller, relayKey: getPublicKey(relaySecret) }, {
    // Exercise the real paced REQ and reconnect timers while advancing
    // wall-clock event timestamps independently for multi-minute watches.
    later(fn, ms) { const id = setTimeout(fn, ms); return () => clearTimeout(id); },
  }, {
    delivery(value) {
      seen.push(value);
      if (value.canWake && !pauseDelivery && value.reason === 'mention') buzz.autoWatch(value);
      changed.emit('change');
      return value.canWake && !pauseDelivery;
    },
    invalidated(room) { if (room) removed.push(room); changed.emit('change'); },
    waitExpired(_room, root) { expired.push(root); changed.emit('change'); },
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
    const content = wakeContent(wake);
    const [, payload] = content.split('\n');
    expect(JSON.parse(payload)).toMatchObject({ id: nested.id, root: root.id, room: STREAM, text: 'after agent reply' });
    expect(content).not.toContain('messages send');
    expect(seen.filter(e => /between windows|agent finally replied/.test(e.text))).toEqual([]);

    roster(DM, 'dm', keys);
    chat(owner, DM, 'untagged after DM grew');
    // The same subscription still carries explicit mentions after the roster changes.
    chat(owner, DM, 'tagged after DM grew', [['p', self]]);
    await until(() => seen.some(e => e.text === 'tagged after DM grew'), 'DM remains reachable after growing');
    expect(seen.some(e => e.text === 'untagged after DM grew')).toBe(false);
    roster(STREAM, 'stream', keys);
    const outsideMention = chat(outsider, STREAM, 'nonmember mention', [['p', self]]);
    const untagged = chat(guest, STREAM, 'ordinary untagged channel post');
    const handoff = chat(guest, STREAM, 'peer review request', [['p', self]]);
    await until(() => seen.some(e => e.id === handoff.id && e.canWake), 'peer mention starts the handoff');
    expect(seen.some(e => e.id === outsideMention.id || e.id === untagged.id)).toBe(false);
    const plain = chat(guest, STREAM, 'peer follow-up without a mention', [['e', handoff.id, '', 'reply']]);
    await until(() => seen.some(e => e.id === plain.id && e.canWake), 'plain reply in the peer-initiated watch');

    const ownQuestion = chat(agent, STREAM, 'peer question');
    const questionTags = [['e', ownQuestion.id, '', 'reply']];
    pauseDelivery = true;
    const early = chat(guest, STREAM, 'fast peer reply', [...questionTags, ['p', self]]);
    await until(() => seen.some(e => e.id === early.id && e.reason === 'mention'), 'peer mention while paused reaches the UI');
    pauseDelivery = false;
    await expect(buzz.awaitReply(STREAM, ownQuestion.id, [third], 300, early.id)).rejects.toThrow('your own signed question');
    await buzz.awaitReply(STREAM, ownQuestion.id, [third], 300, ownQuestion.id);
    await until(() => seen.some(e => e.id === early.id && e.reason === 'peer reply'), 'an already-notified reply wakes after explicit replay');
    const peerWake = seen.find(e => e.id === early.id && e.reason === 'peer reply');
    expect(peerWake && buzz.eligible(peerWake)).toBe(true);
    const second = chat(guest, STREAM, 'second peer reply after one-shot wait', questionTags);
    expect(seen.filter(e => e.id === early.id && e.reason === 'peer reply')).toHaveLength(1);

    // A successful legacy owner watch is independent of a peer expectation;
    // it must not consume the expectation for a different sender.
    const reconnectQuestion = chat(agent, STREAM, 'reconnect question');
    const reconnectTags = [['e', reconnectQuestion.id, '', 'reply']];
    await buzz.awaitReply(STREAM, reconnectQuestion.id, [third], 300);
    const wrongPeer = chat(owner, STREAM, 'wrong peer', reconnectTags);

    for (const ws of sockets.keys()) ws.terminate();
    await until(() => !buzz.membershipReady, 'disconnect');
    const commonTime = seconds();
    chat(owner, STREAM, 'replay one', replyTags, commonTime);
    chat(owner, STREAM, 'replay two', replyTags, commonTime);
    const offline = chat(guest, STREAM, 'expected peer while offline', reconnectTags, commonTime);
    await until(() => seen.some(e => e.text === 'replay one') && seen.some(e => e.text === 'replay two'), 'same-second reconnect catch-up');
    expect(seen.filter(e => e.text === 'plain reply')).toHaveLength(1);
    expect(seen.some(e => e.text === 'between windows')).toBe(false);
    await until(() => seen.some(e => e.id === offline.id && e.reason === 'peer reply'), 'signed peer reply caught up after reconnect');
    expect(seen.some(e => e.id === wrongPeer.id)).toBe(false);
    expect(seen.filter(e => e.id === offline.id)).toHaveLength(1);

    const stopped = chat(agent, STREAM, 'cancelled peer wait');
    await buzz.awaitReply(STREAM, stopped.id, [third], 300);
    buzz.stopAwaitReply(STREAM, stopped.id);
    const afterStop = chat(guest, STREAM, 'reply after stop', [['e', stopped.id, '', 'reply']]);
    await buzz.awaitReply(STREAM, stopped.id, [third], 300);
    buzz.clearWatches();
    const afterClear = chat(guest, STREAM, 'reply after conversation reset', [['e', stopped.id, '', 'reply']]);

    const limitRoot = chat(agent, STREAM, 'thread with a wake budget');
    for (let i = 0; i < 6; i++) {
      await buzz.awaitReply(STREAM, limitRoot.id, [third], 300);
      buzz.stopAwaitReply(STREAM, limitRoot.id);
    }
    await expect(buzz.awaitReply(STREAM, limitRoot.id, [third], 300)).rejects.toThrow('six reply waits');

    const timeout = chat(agent, STREAM, 'no reply arrives');
    await buzz.awaitReply(STREAM, timeout.id, [third], 1);
    await until(() => expired.includes(timeout.id), 'dedicated expiry notification');
    expect(seen.some(e => e.root === timeout.id)).toBe(false);
    expect(seen.some(e => e.id === afterStop.id || e.id === afterClear.id)).toBe(false);
    await buzz.awaitReply(STREAM, timeout.id, [third], 300);
    pauseDelivery = true;
    const suppressed = chat(guest, STREAM, 'reply while paused', [['e', timeout.id, '', 'reply']]);
    await until(() => seen.some(e => e.id === suppressed.id), 'peer reply reaches the existing pause gate');
    expect(seen.some(e => e.id === second.id)).toBe(false);
    pauseDelivery = false;
    expect(() => buzz.stopAwaitReply(STREAM, timeout.id)).toThrow('No reply wait');

    const notice = (kind: number, room: string) => emit(finalizeEvent({ kind, created_at: seconds(), content: '',
      tags: [['h', room], ['p', self], ['t', 'stream']] }, relaySecret));
    notice(44100, LATER);
    roster(LATER, 'stream', keys);
    chat(owner, LATER, 'mention immediately after join', [['p', self]]);
    await until(() => seen.some(e => e.text === 'mention immediately after join'), 'new channel and join-race replay');
    const queued = seen.find(e => e.text === 'mention immediately after join');
    if (!queued) throw new Error('Missing queued delivery');
    expect(buzz.eligible(queued)).toBe(true);
    const revokedQuestion = chat(agent, LATER, 'wait on a channel about to be revoked');
    await buzz.awaitReply(LATER, revokedQuestion.id, [third], 300);
    roster(LATER, 'stream', [controller, third], seconds() + 1);
    notice(44101, LATER);
    await until(() => removed.includes(LATER), 'membership revocation');
    expect(buzz.eligible(queued)).toBe(false);
    expect(() => buzz.stopAwaitReply(LATER, revokedQuestion.id)).toThrow('No reply wait');
    dropAnchorLookup = true;
    await expect(buzz.awaitReply(STREAM, ownQuestion.id, [third], 300, ownQuestion.id)).rejects.toThrow('reply wait was not armed');
    expect(() => buzz.stopAwaitReply(STREAM, ownQuestion.id)).toThrow('No reply wait');
    expect(status).toContain('connected');
  } finally {
    buzz.close();
    for (const ws of sockets.keys()) ws.terminate();
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
}, 15_000);
