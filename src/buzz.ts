import type { Event, Filter } from 'nostr-tools';
import { Relay, hexKey, relaySigner, seconds, type Clock, type Timer } from './relay.ts';
import { label } from './notice.ts';
import { PeerWaits } from './peer-waits.ts';

const ROOM = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const CHAT = [9, 40002, 45001, 45003];
const REPLAY = 15 * 60;
const OVERLAP = 5;
const WATCH = 5 * 60;
const WATCH_MAX = 60 * 60;
const BATCH = 64;
const PAGE = 500;
const DISCOVERY_MAX = 1000;
const WATCHES_MAX = 24;

interface Roster {
  dm: boolean;
  members: Set<string>;
  since: number;
  updated: number;
  eventId: string;
}
interface Watch {
  room: string;
  root: string;
  start: number;
  windows: { start: number; end: number }[];
  hard: number;
}

// Preserve gaps: an agent posting late opens a new window, not coverage of
// replies sent between the first expiry and that post. Merge overlapping windows.
function openWindow(watch: Watch, start: number): void {
  if (start < watch.start || start >= watch.hard) return;
  const intervals = [...watch.windows, { start, end: Math.min(start + WATCH, watch.hard) }]
    .sort((a, b) => a.start - b.start);
  watch.windows = [];
  for (const interval of intervals) {
    const last = watch.windows.at(-1);
    if (last && interval.start <= last.end) last.end = Math.max(last.end, interval.end);
    else watch.windows.push(interval);
  }
}

function inWindow(watch: Watch | undefined, time: number): boolean {
  return !!watch && seconds() < watch.hard && watch.windows.some(window => time >= window.start && time <= window.end);
}
export interface Delivery {
  id: string;
  author: string;
  room: string;
  root: string;
  time: number;
  text: string;
  dm: boolean;
  forum: boolean;
  reason: 'mention' | 'dm' | 'reply' | 'peer reply';
  canWake: boolean;
}
interface Stream {
  close: () => void;
  ready: boolean;
}

interface Message {
  id: string;
  author: string;
  time: number;
  kind: number;
  order: number;
  room: string;
  root: string;
  reply: boolean;
  mention: boolean;
  text: string;
}

function tag(event: Event, name: string): string | undefined {
  return event.tags.find(row => row[0] === name)?.[1];
}

function hasTag(event: Event, name: string, value: string): boolean {
  return event.tags.some(row => row[0] === name && row[1] === value);
}

function thread(event: Event): { root: string; reply: boolean } {
  let root: string | undefined;
  let parent: string | undefined;
  for (const row of event.tags) {
    if (row[0] !== 'e' || !row[1]) continue;
    const id = row[1].toLowerCase();
    if (!hexKey.test(id)) continue;
    if (row[3] === 'root' && root === undefined) root = id;
    if (row[3] === 'reply' && parent === undefined) parent = id;
  }
  return parent ? { root: root ?? parent, reply: true } : { root: event.id, reply: false };
}

function batches(input: Iterable<string>): string[][] {
  const ids = [...input].sort();
  const output: string[][] = [];
  for (let i = 0; i < ids.length; i += BATCH) output.push(ids.slice(i, i + BATCH));
  return output;
}

function ordered(a: Event, b: Event): number {
  return a.created_at - b.created_at || Number(tag(a, 'ms') ?? 0) - Number(tag(b, 'ms') ?? 0);
}

export interface BuzzConfig {
  url: URL;
  secret: Uint8Array;
  self: string;
  owner?: string;
  relayKey?: string;
}

/** Owns relay membership, subscriptions, and routing; has no omp dependency. */
export class Buzz {
  private readonly boot = seconds();
  private readonly lifetime = new AbortController();
  private readonly rooms = new Map<string, Roster>();
  private readonly grants = new Map<string, number>();
  private readonly seen = new Map<string, number>();
  private readonly notified = new Map<string, number>();
  private readonly peerWaits: PeerWaits;
  private readonly watches = new Map<string, Watch>();
  private readonly streams = new Map<string, Stream>();
  private readonly repairs = new Map<string, number>();
  private relay?: Relay;
  private signer?: string;
  private checkpoint = this.boot;
  private refreshTimer?: Timer;
  private refreshDeadline?: Timer;
  private snapshot?: () => void;
  private retry?: Timer;
  private failures = 0;
  private revision = 0;
  private discovered = false;
  private noticesReady = false;
  private state = 'starting';
  private halted = false;
  private gap?: string;
  private grantChecks = 0;

  constructor(
    readonly config: BuzzConfig,
    private readonly clock: Clock,
    private readonly callbacks: {
      delivery(value: Delivery): boolean;
      invalidated(room?: string): void;
      readiness?(ready: boolean): void;
      waitExpired?(room: string, root: string): void;
      status(message: string, warn?: boolean): void;
    },
  ) {
    this.peerWaits = new PeerWaits(clock, () => this.sync(), (room, root) => callbacks.waitExpired?.(room, root));
  }

  summary(as?: string): string {
    const safeAs = label(as);
    const head = safeAs ? `${this.state} as ${safeAs}` : this.state;
    return `${head}; ${this.rooms.size} joined channels, ${this.watches.size} tracked threads, ${this.peerWaits.size} peer reply waits${this.gap ? `; ${this.gap}` : ''}`;
  }

  get membershipReady(): boolean { return this.discovered; }

  /** True after a terminal failure stopped retries; only `reconnect()` restarts the connection. */
  get stopped(): boolean { return this.halted; }

  start(): void { void this.connect(); }

  close(): void {
    this.lifetime.abort();
    this.retry?.();
    this.peerWaits.clear('Buzz disconnected; the reply wait was cancelled.');
    this.resetConnection();
    this.config.secret.fill(0);
    this.watches.clear();
    this.seen.clear();
    this.notified.clear();
  }

  clearWatches(): void {
    this.watches.clear();
    this.peerWaits.clear('The conversation changed; the reply wait was cancelled.');
    this.sync();
  }

  eligible(value: Delivery): boolean {
    if (!this.discovered) return false;
    const room = this.rooms.get(value.room);
    if (!room || !room.members.has(value.author)) return false;
    if (value.author !== this.config.owner && !this.peerCanWake(room, value.reason)) return false;
    if (value.reason === 'peer reply') return !room.dm;
    if (value.time < room.since) return false;
    if (value.reason === 'reply') {
      const watch = this.watches.get(`${value.room}/${value.root}`);
      return inWindow(watch, value.time);
    }
    return value.reason !== 'dm' || (room.dm && room.members.size === 2);
  }

  watch(room: string, root: string, action: 'start' | 'renew' | 'stop', at = seconds()): string {
    const key = `${room}/${root}`;
    const current = this.watches.get(key);
    if (action === 'stop') {
      if (!this.watches.delete(key)) throw new Error('This thread is not being tracked');
      this.sync();
      return 'Stopped watching this thread.';
    }
    if (!this.discovered || !this.rooms.has(room) || this.rooms.get(room)?.dm) throw new Error('Not a joined non-DM channel');
    if (!hexKey.test(root) || (action === 'renew' && !current)) throw new Error('No matching thread to renew, or invalid root event ID');
    this.prune();
    if (!current && this.watches.size >= WATCHES_MAX) throw new Error('Too many tracked threads');
    if (current && current.hard <= seconds()) throw new Error('The watch reached its one-hour limit');
    const watch = current ?? { room, root, start: at, hard: at + WATCH_MAX, windows: [] };
    openWindow(watch, at);
    this.watches.set(key, watch);
    this.sync();
    return 'Watching for channel members’ replies for up to five minutes.';
  }

  /** Arm one peer reply on an existing thread, optionally replaying from our own question. */
  async awaitReply(room: string, root: string, authors: string[], duration: number, after?: string, signal?: AbortSignal): Promise<void> {
    const roster = this.rooms.get(room);
    if (!ROOM.test(room) || !hexKey.test(root)) throw new Error('Use a channel UUID and canonical thread root event ID.');
    if (!this.discovered || !roster || roster.dm) throw new Error('Not a joined non-DM channel.');
    if (authors.includes(this.config.self)) throw new Error('A peer reply wait cannot include your own public key.');
    if (after !== undefined && !hexKey.test(after)) throw new Error('Use your question event ID for after.');
    signal?.throwIfAborted();
    await this.peerWaits.arm(room, root, authors, duration, after === undefined ? undefined : async cancelled => {
      const lookupSignal = signal ? AbortSignal.any([cancelled, signal]) : cancelled;
      return this.questionTime(room, root, after, lookupSignal);
    });
  }

  stopAwaitReply(room: string, root: string): void {
    if (!this.peerWaits.end(`${room}/${root}`, 'The Buzz reply wait was cancelled.')) throw new Error('No reply wait is active for this thread.');
    this.sync();
  }

  private async questionTime(room: string, root: string, id: string, cancelled: AbortSignal): Promise<number> {
    const relay = this.relay;
    if (!relay) throw new Error('Buzz disconnected; the reply wait was not armed.');
    const signal = AbortSignal.any([cancelled, AbortSignal.timeout(10_000)]);
    signal.throwIfAborted();
    const request = Promise.withResolvers<number>();
    let ownQuestion: Event | undefined;
    const close = relay.subscribe([{ kinds: CHAT, ids: [id], '#h': [room], limit: 1 }], {
      event: event => {
        if (event.id === id && event.pubkey === this.config.self && tag(event, 'h') === room &&
            thread(event).root === root) ownQuestion = event;
      },
      eose: () => {
        const now = seconds();
        if (!ownQuestion || ownQuestion.created_at < now - REPLAY || ownQuestion.created_at > now ||
            this.relay !== relay || !this.rooms.has(room)) {
          request.reject(new Error('Anchor must be your own signed question in this thread, no older than 15 minutes.'));
        } else request.resolve(ownQuestion.created_at);
      },
      closed: () => request.reject(new Error('Buzz refused the question lookup; the reply wait was not armed.')),
    });
    const abort = () => request.reject(cancelled.aborted ? cancelled.reason : new Error('Question lookup timed out; the reply wait was not armed.'));
    signal.addEventListener('abort', abort, { once: true });
    try { return await request.promise; }
    finally { signal.removeEventListener('abort', abort); close(); }
  }

  autoWatch(value: Delivery): void {
    if (value.reason !== 'mention' || this.rooms.get(value.room)?.dm) return;
    const key = `${value.room}/${value.root}`;
    if (this.watches.has(key)) return;
    try { this.watch(value.room, value.root, 'start', Math.min(seconds(), value.time)); }
    catch { this.callbacks.status('Could not start a Buzz thread watch', true); }
  }

  private status(message: string, warn = false): void {
    this.state = message;
    this.callbacks.status(message, warn);
  }

  private async connect(): Promise<void> {
    if (this.lifetime.signal.aborted) return;
    this.status('connecting');
    try {
      this.signer ??= this.config.relayKey ?? await relaySigner(this.config.url, AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(8_000)]));
      if (this.lifetime.signal.aborted) return;
      this.relay = new Relay(this.config.url, this.config.secret, this.clock, {
        ready: () => this.subscribeNotices(),
        ended: (reason, terminal) => this.disconnected(reason, terminal),
        healthy: () => this.healthy(),
        warn: () => this.coverage('Relay rate limited a subscription'),
      });
    } catch {
      if (!this.lifetime.signal.aborted) this.disconnected('Cannot connect or verify the relay signing key', false);
    }
  }

  private disconnected(reason: string, terminal: boolean): void {
    this.resetConnection();
    if (this.lifetime.signal.aborted) return;
    if (terminal) {
      this.halted = true;
      this.peerWaits.clear('Buzz authentication failed; the reply wait was cancelled.');
      this.status(`${reason}; stopped (use /buzz reconnect)`, true);
      return;
    }
    const delay = Math.min(60_000, 1000 * 2 ** Math.min(6, this.failures++)) * (0.75 + Math.random() * 0.25);
    this.status(`${reason}; retry in ${Math.ceil(delay / 1000)}s`, true);
    this.retry = this.clock.later(() => { this.retry = undefined; this.start(); }, delay);
  }

  reconnect(): void {
    this.retry?.();
    this.retry = undefined;
    this.failures = 0;
    this.halted = false;
    if (this.relay) this.disconnected('Reconnecting', false);
    else if (this.state !== 'connecting') this.start();
  }

  private resetConnection(): void {
    this.peerWaits.clear('Buzz disconnected during the question lookup; the reply wait was not armed.', undefined, true);
    this.discovered = false;
    this.noticesReady = false;
    this.relay?.close();
    this.relay = undefined;
    for (const stream of this.streams.values()) stream.close();
    this.streams.clear();
    this.repairs.clear();
    this.snapshot = undefined;
    this.refreshTimer?.();
    this.refreshDeadline?.();
    this.refreshTimer = this.refreshDeadline = undefined;
    this.callbacks.readiness?.(false);
  }

  private coverage(reason: string): void {
    if (this.gap === reason) return;
    this.gap = reason;
    this.callbacks.status(`${reason}; check Buzz history for missed messages`, true);
  }

  private floor(): number {
    return Math.max(this.boot, this.checkpoint - OVERLAP, seconds() - REPLAY);
  }

  private healthy(): void {
    this.prune();
    this.sync();
    for (const [key, stream] of this.streams) if (stream.ready) this.repairs.delete(key);
    if (!this.discovered || this.snapshot || this.refreshTimer || [...this.streams.values()].some(s => !s.ready)) return;
    this.failures = 0;
    this.checkpoint = seconds();
    if (this.gap === 'A subscription closed; retrying') {
      this.gap = undefined;
      this.status('connected');
    }
  }

  private subscribeNotices(): void {
    const relay = this.relay;
    if (!relay) return;
    if (this.checkpoint < seconds() - REPLAY) this.coverage('Disconnect exceeded the 15-minute replay window');
    const replay: Event[] = [];
    this.status('checking membership');
    const deadline = this.clock.later(() => {
      if (this.relay === relay && !this.noticesReady) this.disconnected('Membership subscription timed out', false);
    }, 15_000);
    relay.subscribe([{ kinds: [44100, 44101], '#p': [this.config.self], since: this.floor(), limit: PAGE }], {
      event: event => {
        if (this.noticesReady) this.notice(event);
        else if (replay.length < PAGE) replay.push(event);
      },
      eose: () => {
        deadline();
        if (this.noticesReady) return;
        if (replay.length >= PAGE) this.coverage('Membership notice replay reached the relay limit');
        for (const event of replay.sort(ordered)) this.notice(event);
        replay.length = 0;
        this.noticesReady = true;
        this.refresh();
      },
      closed: () => { deadline(); this.disconnected('Membership subscription refused', false); },
    });
  }

  private notice(event: Event): void {
    if (event.pubkey !== this.signer || ![44100, 44101].includes(event.kind) || !hasTag(event, 'p', this.config.self)) return;
    const room = tag(event, 'h');
    if (!room || !ROOM.test(room)) return;
    if (event.kind === 44101) {
      this.remove(room);
      this.grants.delete(room);
    } else if (!this.rooms.has(room)) {
      if (this.grants.size >= DISCOVERY_MAX && !this.grants.has(room)) {
        this.coverage('Too many pending membership changes');
      } else this.grants.set(room, Math.max(this.floor(), Math.min(seconds(), event.created_at)));
      this.grantChecks = 0;
    }
    // A signed membership change can make a previously refused batch valid.
    for (const [key, attempts] of this.repairs) if (attempts > 4 && key.includes(room)) {
      this.streams.get(key)?.close();
      this.streams.delete(key);
      this.repairs.delete(key);
    }
    this.revision++;
    if (this.noticesReady && !this.snapshot) this.scheduleRefresh();
  }

  private remove(room: string): void {
    this.rooms.delete(room);
    for (const [key, watch] of this.watches) if (watch.room === room) this.watches.delete(key);
    this.peerWaits.clear('Buzz channel access was lost; the reply wait was cancelled.', room);
    this.callbacks.invalidated(room);
  }

  private scheduleRefresh(delay = 100): void {
    if (this.refreshTimer !== undefined) return;
    this.refreshTimer = this.clock.later(() => { this.refreshTimer = undefined; this.refresh(); }, delay);
  }

  private parseRoster(event: Event): [string, Roster] | undefined {
    if (event.kind !== 39002 || event.pubkey !== this.signer) return;
    const room = tag(event, 'd');
    if (!room || !ROOM.test(room)) return;
    const type = tag(event, 't');
    // Workflow and system rooms are not conversation surfaces.
    if (type !== 'dm' && type !== 'stream' && type !== 'forum') return;
    const members = new Set<string>();
    for (const [name, pubkey] of event.tags) if (name === 'p' && pubkey && hexKey.test(pubkey)) members.add(pubkey);
    return [room, { dm: type === 'dm', members, since: this.rooms.get(room)?.since ?? this.grants.get(room) ?? this.floor(),
      updated: event.created_at, eventId: event.id }];
  }

  private applyRoster(room: string, next: Roster): void {
    const previous = this.rooms.get(room);
    if (previous && (next.updated < previous.updated ||
      (next.updated === previous.updated && next.eventId > previous.eventId))) return;
    if (next.members.has(this.config.self)) this.rooms.set(room, next);
    else this.remove(room);
  }

  private refresh(): void {
    if (!this.relay || this.snapshot) return;
    const revision = this.revision;
    const fresh = new Map<string, Roster>();
    let count = 0;
    this.refreshDeadline = this.clock.later(() => this.disconnected('Membership snapshot timed out', false), 15_000);
    this.snapshot = this.relay.subscribe([{ kinds: [39002], '#p': [this.config.self], limit: DISCOVERY_MAX }], {
      event: event => {
        count++;
        const pair = this.parseRoster(event);
        if (pair?.[1].members.has(this.config.self)) fresh.set(...pair);
      },
      eose: () => {
        this.snapshot?.();
        this.snapshot = undefined;
        this.refreshDeadline?.();
        this.refreshDeadline = undefined;
        if (revision !== this.revision) { this.scheduleRefresh(); return; }
        for (const room of this.rooms.keys()) if (!fresh.has(room)) this.remove(room);
        for (const pair of fresh) {
          this.applyRoster(...pair);
          this.grants.delete(pair[0]);
        }
        // The relay emits an add notice before it publishes the new roster.
        if (this.grants.size && this.grantChecks < 3) this.scheduleRefresh(250 * 2 ** this.grantChecks++);
        else if (this.grants.size) {
          this.coverage('A membership add did not appear in the signed roster');
          this.grants.clear();
        }
        this.discovered = true;
        this.callbacks.readiness?.(true);
        this.status('connected');
        if (count >= DISCOVERY_MAX) this.coverage('Membership snapshot reached 1,000 rooms');
        this.sync();
      },
      closed: () => this.disconnected('Membership snapshot refused', false),
    });
  }

  private sync(): void {
    const relay = this.relay;
    if (!relay || !this.discovered) return;
    const next = new Map<string, () => Stream>();
    const mentions: string[] = [], dm: string[] = [];
    for (const [room, roster] of this.rooms) (roster.dm ? dm : mentions).push(room);
    for (const rooms of batches(this.rooms.keys())) {
      const key = `roster:${rooms}`;
      next.set(key, () => {
        const found = new Set<string>();
        const stream: Stream = { ready: false, close: relay.subscribe([{ kinds: [39002], '#d': rooms, limit: BATCH }], {
          event: event => {
            const pair = this.parseRoster(event);
            if (!pair || !rooms.includes(pair[0]) || !this.rooms.has(pair[0])) return;
            found.add(pair[0]);
            this.applyRoster(...pair);
            if (stream.ready) this.sync();
          },
          eose: () => {
            if (stream.ready) return;
            for (const room of rooms) if (!found.has(room)) this.remove(room);
            stream.ready = true;
            this.sync();
          },
          closed: reason => this.repairStream(key, stream, reason),
        }) };
        return stream;
      });
    }
    for (const rooms of batches(mentions)) {
      const key = `mention:${rooms}`;
      next.set(key, () => this.messages(relay, key, {
        kinds: CHAT, '#h': rooms, '#p': [this.config.self], since: this.filterSince(rooms), limit: PAGE,
      }));
    }
    // Watch all DMs and select implicit one-to-one wakes using the current
    // roster. Replacing a #p filter on a participant transition can miss DMs.
    for (const rooms of batches(dm)) {
      const key = `dm:${rooms}`;
      next.set(key, () => this.messages(relay, key, {
        kinds: CHAT, '#h': rooms, since: this.filterSince(rooms), limit: PAGE,
      }));
    }
    for (const [id, watch] of this.watches) if (this.rooms.has(watch.room)) {
      const key = `watch:${id}`;
      next.set(key, () => this.messages(relay, key, {
        kinds: CHAT, '#h': [watch.room], '#e': [watch.root],
        since: Math.max(this.boot, seconds() - REPLAY, watch.start, this.rooms.get(watch.room)?.since ?? 0), limit: PAGE,
      }));
    }
    // A separate stream can replay the question-to-arming gap even if the
    // owner watch for this thread is already live.
    for (const { key: id, room, root, since, authors } of this.peerWaits.subscriptions()) if (this.rooms.has(room)) {
      const key = `await:${id}`;
      next.set(key, () => this.messages(relay, key, {
        kinds: CHAT, '#h': [room], '#e': [root], authors, since, limit: PAGE,
      }, true));
    }
    for (const [key, stream] of this.streams) if (!next.has(key)) {
      stream.close();
      this.streams.delete(key);
      this.repairs.delete(key);
    }
    for (const [key, start] of next) if (!this.streams.has(key)) this.streams.set(key, start());
  }

  private repairStream(key: string, stream: Stream, reason: string): void {
    stream.ready = false;
    const restricted = /^restricted:/.test(reason);
    if (key.startsWith('roster:') || restricted) this.scheduleRefresh();
    const attempt = (this.repairs.get(key) ?? 0) + 1;
    this.repairs.set(key, attempt);
    if (attempt > 4) {
      if (restricted) this.coverage('A subscription remains restricted');
      else this.disconnected('Subscription recovery failed; reconnecting', false);
      return;
    }
    this.coverage('A subscription closed; retrying');
    const requested = Number(reason.match(/retry in (\d+)s/)?.[1] ?? 0);
    const delay = Math.min(60_000, Math.max(requested * 1000, 1000 * 2 ** (attempt - 1)));
    const cancel = this.clock.later(() => {
      if (this.streams.get(key) !== stream) return;
      this.streams.delete(key);
      this.sync();
    }, delay);
    const close = stream.close;
    stream.close = () => { cancel(); close(); };
  }

  private filterSince(rooms: string[]): number {
    return Math.max(this.floor(), Math.min(...rooms.map(room => this.rooms.get(room)?.since ?? this.floor())));
  }

  private messages(relay: Relay, key: string, filter: Filter, peerOnly = false): Stream {
    const backlog: Message[] = [];
    let overflow = false;
    const stream: Stream = { ready: false, close: relay.subscribe([filter], {
      event: event => {
        // Keep only the fields used for routing, not whole 512 KiB frames.
        const room = tag(event, 'h');
        if (!room || !ROOM.test(room) || !CHAT.includes(event.kind)) return;
        const message: Message = {
          id: event.id, author: event.pubkey, time: event.created_at, kind: event.kind, order: Number(tag(event, 'ms') ?? 0),
          room, ...thread(event), text: event.content.slice(0, 8000),
          mention: event.tags.some(row => row[0] === 'p' && row[1] === this.config.self && row[3] !== 'owner'),
        };
        if (stream.ready) this.message(message, peerOnly);
        else if (backlog.length < PAGE) backlog.push(message);
        else overflow = true;
      },
      eose: () => {
        if (stream.ready) return;
        stream.ready = true;
        if (overflow || backlog.length >= PAGE) this.coverage('Message replay reached the subscription limit');
        backlog.sort((a, b) => a.time - b.time || a.order - b.order ||
          Number(b.author === this.config.self) - Number(a.author === this.config.self));
        for (const event of backlog) this.message(event, peerOnly);
        backlog.length = 0;
      },
      closed: reason => { backlog.length = 0; this.repairStream(key, stream, reason); },
    }) };
    return stream;
  }

  private prune(): void {
    const now = seconds();
    let oldest = now - REPLAY - OVERLAP;
    for (const wait of this.peerWaits.subscriptions()) oldest = Math.min(oldest, wait.since);
    for (const cache of [this.seen, this.notified]) for (const [id, time] of cache) if (time < oldest) cache.delete(id);
    for (const [id, watch] of this.watches) if (watch.hard <= now) this.watches.delete(id);
  }

  /** Signed current members may wake only by a channel mention or scoped reply. */
  private peerCanWake(room: Roster, reason: Delivery['reason']): boolean {
    return !room.dm && (reason === 'mention' || reason === 'reply' || reason === 'peer reply');
  }

  private message({ room: roomId, author, time, id, root, reply, mention, text, kind }: Message, peerOnly: boolean): void {
    if (!this.discovered || this.seen.has(id)) return;
    const room = this.rooms.get(roomId);
    if (!room || !room.members.has(author) || time > seconds() + 120) return;
    const watch = this.watches.get(`${roomId}/${root}`);
    if (author === this.config.self) {
      if (watch && reply) openWindow(watch, Math.min(seconds(), time));
      return;
    }
    const key = `${roomId}/${root}`;
    const expected = !room.dm && reply && this.peerWaits.match(key, author, time);
    if (!expected && (peerOnly || time < room.since || this.notified.has(id))) return;
    const direct = room.dm && room.members.size === 2;
    const watched = !room.dm && reply && inWindow(watch, time);
    const reason = expected ? 'peer reply' : mention ? 'mention' : direct ? 'dm' : watched ? 'reply' : undefined;
    if (!reason) return;
    if (this.seen.size >= 8192 || this.notified.size >= 8192) this.prune();
    const canWake = author === this.config.owner || this.peerCanWake(room, reason);
    if (canWake && this.seen.size >= 8192) { this.coverage('Delivery dedupe capacity exceeded'); return; }
    if (expected) {
      this.peerWaits.end(key, 'The expected peer reply arrived.');
      this.sync();
    }
    if (!canWake && this.notified.size >= 8192) { this.coverage('Notification dedupe capacity exceeded'); return; }
    const queued = this.callbacks.delivery({ id, author, room: roomId, root, time, reason, text,
      dm: room.dm, forum: kind === 45001 || kind === 45003, canWake });
    if (queued) this.seen.set(id, time);
    else if (this.notified.size < 8192) this.notified.set(id, time);
  }
}
