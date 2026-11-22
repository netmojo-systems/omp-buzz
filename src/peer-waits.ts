import { hexKey, seconds, type Clock, type Timer } from './relay.ts';

const HOUR = 3600;
const MAX_WAITS = 8;
const MAX_HISTORY_THREADS = 256;

interface Pending {
  room: string;
  root: string;
  authors: string[];
  deadline: number;
  abort: AbortController;
  cancel: Timer;
  since?: number;
}

/** Per-listener policy for requested peer replies; it owns no sockets or model turns. */
export class PeerWaits {
  private readonly pending = new Map<string, Pending>();
  private readonly history = new Map<string, number[]>();

  constructor(private readonly clock: Clock, private readonly changed: () => void,
    private readonly expired: (room: string, root: string) => void) {}

  get size(): number { return this.pending.size; }

  *subscriptions() {
    for (const [key, wait] of this.pending) {
      if (wait.since !== undefined && Date.now() < wait.deadline) {
        yield { key, room: wait.room, root: wait.root, authors: wait.authors, since: wait.since };
      }
    }
  }

  async arm(room: string, root: string, authors: string[], duration: number,
    resolveSince?: (signal: AbortSignal) => Promise<number>): Promise<void> {
    if (!authors.length || authors.length > 16 || authors.some(author => !hexKey.test(author))) {
      throw new Error('Supply 1–16 peer public keys in hex.');
    }
    if (!Number.isInteger(duration) || duration < 1 || duration > HOUR) throw new Error('Wait duration must be 1–3600 seconds.');
    const key = `${room}/${root}`;
    if (this.pending.has(key)) throw new Error('A reply wait is already active for this thread.');
    if (this.pending.size >= MAX_WAITS) throw new Error('At most eight Buzz reply waits can be active.');
    const armed = seconds();
    for (const [id, times] of this.history) {
      while (times.length && times[0] <= armed - HOUR) times.shift();
      if (!times.length) this.history.delete(id);
    }
    if (!this.history.has(key) && this.history.size >= MAX_HISTORY_THREADS) throw new Error('Too many threads have used reply waits in the last hour.');
    const times = this.history.get(key) ?? [];
    if (times.length >= 6) throw new Error('At most six reply waits can be armed per thread in an hour.');
    const abort = new AbortController();
    const deadline = Date.now() + duration * 1000;
    const wait: Pending = { room, root, authors: [...new Set(authors)], deadline, abort,
      cancel: this.clock.later(() => {
        if (this.pending.get(key) !== wait) return;
        this.end(key, 'The reply wait expired before it could be armed.');
        if (wait.since !== undefined) this.expired(room, root);
        this.changed();
      }, duration * 1000) };
    this.pending.set(key, wait);
    // Reserve the slot while the anchor is in flight; refund failed attempts.
    this.history.set(key, times);
    times.push(armed);
    try {
      const since = resolveSince ? await resolveSince(abort.signal) : armed;
      if (abort.signal.aborted) throw abort.signal.reason;
      if (Date.now() >= deadline) throw new Error('The reply wait expired before it could be armed.');
      wait.since = since;
      this.changed();
    } catch (error) {
      if (this.pending.get(key) === wait) this.end(key, 'Could not arm the Buzz reply wait.');
      const index = times.lastIndexOf(armed);
      if (index >= 0) times.splice(index, 1);
      if (!times.length && this.history.get(key) === times) this.history.delete(key);
      throw error;
    }
  }

  /** The only path that admits an expected peer reply. */
  match(key: string, author: string, time: number): boolean {
    const wait = this.pending.get(key);
    return wait?.since !== undefined && Date.now() < wait.deadline && time >= wait.since &&
      time * 1000 < wait.deadline && wait.authors.includes(author);
  }

  end(key: string, explanation: string): boolean {
    const wait = this.pending.get(key);
    if (!wait) return false;
    this.pending.delete(key);
    wait.cancel();
    wait.abort.abort(new Error(explanation));
    return true;
  }

  clear(explanation: string, room?: string, unresolvedOnly = false): void {
    for (const [key, wait] of this.pending) {
      if ((room === undefined || wait.room === room) && (!unresolvedOnly || wait.since === undefined)) this.end(key, explanation);
    }
  }
}
