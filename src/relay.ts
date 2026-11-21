import WebSocket from 'ws';
import { finalizeEvent, validateEvent, verifyEvent } from 'nostr-tools/pure';
import type { Event, Filter } from 'nostr-tools';
import { matchFilters } from 'nostr-tools/filter';

export const seconds = () => Math.floor(Date.now() / 1000);
export const hexKey = /^[a-f0-9]{64}$/;
export type Timer = () => void;
export interface Clock {
  later(fn: () => void, ms: number): Timer;
}

interface Subscription {
  event(event: Event): void;
  eose(): void;
  closed(reason: string): void;
}

interface ActiveSubscription {
  handler: Subscription;
  filters: Filter[];
  waiting?: Timer;
}

/** Fetch the relay's advertised signing key over the same trusted HTTPS origin. */
export async function relaySigner(url: URL, signal: AbortSignal): Promise<string> {
  const http = new URL(url);
  http.protocol = 'https:';
  const response = await fetch(http, { headers: { Accept: 'application/nostr+json' }, redirect: 'error', signal });
  if (!response.ok || !response.body) throw new Error(`NIP-11 returned HTTP ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let body = '';
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 64 * 1024) throw new Error('NIP-11 response exceeds 64 KiB');
      body += decoder.decode(value, { stream: true });
    }
    body += decoder.decode();
  } finally {
    await reader.cancel();
  }
  const info: unknown = JSON.parse(body);
  const key = info && typeof info === 'object' && 'self' in info ? info.self : undefined;
  if (typeof key !== 'string' || !hexKey.test(key)) throw new Error('NIP-11 has no relay signing key');
  return key;
}

/** One connection generation. All callbacks become inert after teardown. */
export class Relay {
  private readonly ws: WebSocket;
  private readonly subs = new Map<string, ActiveSubscription>();
  private readonly timers = new Set<Timer>();
  private readonly requests = new Set<string>();
  private id = 0;
  private auth?: string;
  private authenticated = false;
  private dead = false;
  private pumpTimer?: Timer;
  private deadline?: Timer;
  private nextRequestAt = 0;
  private pingDeadline?: Timer;

  constructor(
    private readonly url: URL,
    private readonly secret: Uint8Array,
    private readonly clock: Clock,
    private readonly callbacks: {
      ready(): void;
      ended(reason: string, terminal: boolean): void;
      healthy(): void;
      warn(message: string): void;
    },
  ) {
    this.ws = new WebSocket(url, { handshakeTimeout: 8_000, maxPayload: 512 * 1024, perMessageDeflate: false });
    this.deadline = this.later(() => this.end('Timed out authenticating'), 9_000);
    this.ws.on('message', (data, binary) => {
      if (this.dead || binary) return;
      try {
        this.frame(JSON.parse(data.toString()));
      } catch {
        this.end('Invalid relay frame or subscription handler failed');
      }
    });
    this.ws.on('pong', () => {
      if (this.dead || !this.pingDeadline) return;
      this.clear(this.pingDeadline);
      this.pingDeadline = undefined;
      try {
        this.callbacks.healthy();
        this.later(() => this.ping(), 30_000);
      } catch {
        this.end('Relay heartbeat handler failed');
      }
    });
    this.ws.on('error', () => this.end('Relay socket failed'));
    this.ws.on('close', (code) => this.end(`Relay disconnected (${code})`));
  }

  subscribe(filters: Filter[], handler: Subscription): () => void {
    if (this.dead) throw new Error('Relay is closed');
    if (this.subs.size >= 160) throw new Error('Local subscription limit reached');
    const id = `omp-buzz-${++this.id}`;
    this.subs.set(id, { handler, filters });
    this.requests.add(id);
    this.pump();
    return () => {
      const sub = this.subs.get(id);
      if (!sub) return;
      this.subs.delete(id);
      this.clear(sub.waiting);
      if (this.requests.delete(id)) return;
      this.send(['CLOSE', id]);
    };
  }

  close(): void {
    if (this.dead) return;
    this.dead = true;
    for (const timer of this.timers) timer();
    this.timers.clear();
    this.subs.clear();
    this.requests.clear();
    this.ws.terminate();
  }

  private end(reason: string, terminal = false): void {
    if (this.dead) return;
    this.close();
    this.callbacks.ended(reason, terminal);
  }

  private later(fn: () => void, ms: number): Timer {
    const timer = this.clock.later(() => {
      this.timers.delete(timer);
      if (!this.dead) fn();
    }, ms);
    this.timers.add(timer);
    return timer;
  }

  private clear(timer?: Timer): void {
    if (timer === undefined) return;
    timer();
    this.timers.delete(timer);
  }

  private ping(): void {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.ping();
    this.pingDeadline = this.later(() => this.end('Relay heartbeat timed out'), 10_000);
  }

  private send(frame: unknown[]): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(frame), error => {
      if (error) this.end('Could not write to relay');
    });
  }

  private pump(): void {
    if (this.dead || !this.authenticated || this.auth || this.pumpTimer || this.requests.size === 0) return;
    const wait = this.nextRequestAt - performance.now();
    if (wait > 0) {
      this.pumpTimer = this.later(() => { this.pumpTimer = undefined; this.pump(); }, wait);
      return;
    }
    const id = this.requests.values().next().value;
    if (!id) return;
    const sub = this.subs.get(id);
    if (!sub) throw new Error('Queued subscription was not registered');
    this.requests.delete(id);
    this.nextRequestAt = performance.now() + 135;
    sub.waiting = this.later(() => {
      this.subs.delete(id);
      this.send(['CLOSE', id]);
      sub.handler.closed('error: subscription did not reach EOSE');
    }, 20_000);
    this.send(['REQ', id, ...sub.filters]);
    this.pump();
  }

  private frame(frame: unknown): void {
    if (!Array.isArray(frame)) return;
    const [op, id, value] = frame;
    if (op === 'AUTH' && typeof id === 'string' && id.length <= 1024) {
      const event = finalizeEvent({ kind: 22242, created_at: seconds(), content: '', tags: [['relay', this.url.href], ['challenge', id]] }, this.secret);
      this.auth = event.id;
      this.clear(this.deadline);
      this.deadline = this.later(() => this.end('Timed out waiting for NIP-42 acknowledgement'), 5_000);
      this.send(['AUTH', event]);
      return;
    }
    if (op === 'OK' && this.auth && id === this.auth) {
      if (value !== true) {
        const reason = frame[3];
        const transient = typeof reason === 'string' && /^(error|rate-limited):/.test(reason);
        this.end(transient ? 'Relay could not authenticate right now' : 'Buzz rejected this identity or the NIP-42 URL', !transient);
        return;
      }
      this.auth = undefined;
      this.clear(this.deadline);
      if (!this.authenticated) {
        this.authenticated = true;
        this.callbacks.ready();
        this.later(() => this.ping(), 30_000);
      }
      this.pump();
      return;
    }
    if (!this.authenticated || typeof id !== 'string') return;
    if (op === 'NOTICE' && /^rate-limit/i.test(id)) {
      this.callbacks.warn('Relay rate limited a request; catch-up may be incomplete');
      return;
    }
    const sub = this.subs.get(id);
    if (!sub || this.requests.has(id)) return;
    if (op === 'EVENT' && validateEvent(value) && matchFilters(sub.filters, value) && verifyEvent(value)) sub.handler.event(value);
    else if (op === 'EOSE') {
      this.clear(sub.waiting);
      sub.waiting = undefined;
      sub.handler.eose();
    }
    else if (op === 'CLOSED') {
      this.clear(sub.waiting);
      this.subs.delete(id);
      sub.handler.closed(typeof value === 'string' ? value : 'closed');
    }
  }
}
