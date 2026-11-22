import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { fileURLToPath } from 'node:url';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { z } from 'zod';
import * as bindings from '../src/binding.ts';
import { Buzz, type Delivery } from '../src/buzz.ts';
import ompBuzz from '../src/index.ts';

const author = 'a'.repeat(64);
const room = '00000000-0000-0000-0000-000000000001';
const identity = { name: 'test', agent: 'b'.repeat(64), owner: author, relay: 'wss://test.invalid/' };
const sender = [{ pubkey: author, display_name: 'Alice' }];
const channel = { name: 'General' };
const settle = () => new Promise<void>(resolve => setImmediate(resolve));
interface CliResult { code: number; stdout: string; stderr: string; killed: boolean }
const ok = (body: unknown): CliResult => ({ code: 0, stdout: JSON.stringify(body), stderr: '', killed: false });

afterEach(() => mock.restore());

function setup() {
  const handlers = new Map<string, (event: unknown, context: ExtensionContext) => void>();
  const calls: { args: string[]; signal?: AbortSignal; finish: (result: CliResult) => void }[] = [];
  const sent: Record<string, unknown>[] = [];
  const notices: string[] = [];
  let now = 1_000_000;
  let sessionId = 'first';
  let nextTimer = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const ctx = {
    cwd: '/test-project', agent: { kind: 'main' }, mode: 'tui',
    sessionManager: { getSessionId: () => sessionId },
    sessionModes: { getState: () => ({ plan: { status: 'inactive' } }) },
    ui: { notify: (message: string) => notices.push(message), setStatus() {}, onTerminalInput: () => () => {} },
    isIdle: () => true, hasPendingMessages: () => false,
    setTimeout(run: () => void, ms: number) {
      const id = ++nextTimer;
      timers.set(id, { at: now + ms, run });
      return id;
    },
    clearTimer: (id: number) => timers.delete(id),
  } as unknown as ExtensionContext;
  const pi = {
    registerMessageRenderer() {}, registerFlag() {}, registerCommand() {}, registerTool() {}, zod: z,
    getFlag: () => undefined,
    on: (event: string, handler: (event: unknown, context: ExtensionContext) => void) => handlers.set(event, handler),
    exec(_bin: string, args: string[], { signal }: { signal?: AbortSignal }) {
      const { promise, resolve } = Promise.withResolvers<CliResult>();
      calls.push({ args: args.slice(6), signal, finish: resolve });
      return promise;
    },
    sendMessage: ({ content }: { content: string }) => sent.push(JSON.parse(content.split('\n').at(-1)!)),
  } as unknown as ExtensionAPI;
  const event = (type: string) => handlers.get(type)!({ type }, ctx);
  let relay: Buzz['callbacks'];
  // Start at the signed relay's delivery boundary; the WebSocket test covers the wire path.
  spyOn(Buzz.prototype, 'start').mockImplementation(function (this: Buzz) {
    Object.defineProperty(this, 'membershipReady', { value: true });
    relay = this['callbacks'];
    relay.readiness!(true);
  });
  spyOn(Buzz.prototype, 'eligible').mockReturnValue(true);
  spyOn(Buzz.prototype, 'autoWatch').mockImplementation(() => {});
  spyOn(Bun, 'which').mockReturnValue(fileURLToPath(import.meta.url));
  spyOn(bindings, 'projectRoot').mockReturnValue(ctx.cwd);
  spyOn(bindings, 'loadBinding').mockReturnValue(identity);
  spyOn(bindings, 'approved').mockReturnValue(true);
  spyOn(bindings, 'readKey').mockReturnValue({ secret: Buffer.alloc(32), agent: identity.agent });
  spyOn(bindings, 'claim').mockImplementation(() => new Database(':memory:'));
  spyOn(bindings, 'publishLease').mockReturnValue(() => {});
  spyOn(Date, 'now').mockImplementation(() => now);
  ompBuzz(pi);
  event('session_start');

  return {
    calls, sent, notices,
    connected() { relay.status('connected'); },
    receive(text: string) {
      const delivery: Delivery = {
        id: text, root: text, author, room, text, time: Math.floor(now / 1000) + 1,
        dm: false, forum: false, reason: 'mention', canWake: true,
      };
      relay.delivery(delivery);
    },
    reset() { sessionId = 'second'; event('session_clear'); },
    close() { event('session_shutdown'); },
    advance(ms: number) {
      const target = now + ms;
      for (;;) {
        const next = [...timers].filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        const [id, timer] = next;
        now = timer.at;
        timers.delete(id);
        timer.run();
      }
      now = target;
    },
  };
}

test('auto-connect reports ready once without sending the owner a DM', () => {
  const wake = setup();
  try {
    expect(wake.notices).toEqual([]);
    wake.connected();
    wake.connected();
    expect(wake.notices).toEqual([expect.stringMatching(/^Buzz: .*0 pending; wakes enabled$/)]);
    expect(wake.calls).toEqual([]);
  } finally { wake.close(); }
});

test('queued wakes share lookups and retry only a failed name', async () => {
  const wake = setup();
  try {
    wake.receive('first');
    wake.receive('second');
    expect(wake.calls.map(call => call.args)).toEqual([
      ['users', 'get', '--pubkey', author], ['channels', 'get', '--channel', room],
    ]);
    wake.calls[0].finish({ ...ok(null), code: 1 });
    wake.calls[1].finish(ok(channel));
    await settle();
    wake.advance(250);
    expect(wake.sent.map(({ text, sender, channel }) => [text, sender, channel])).toEqual([
      ['first', undefined, 'General'], ['second', undefined, 'General'],
    ]);

    wake.receive('third');
    expect(wake.calls.slice(2).map(call => call.args)).toEqual([['users', 'get', '--pubkey', author]]);
    wake.calls[2].finish(ok(sender));
    await settle();
    wake.advance(0);
    expect(wake.sent[2]).toMatchObject({ text: 'third', sender: 'Alice', channel: 'General' });
  } finally { wake.close(); }
});

test('a wake is delivered once without names when lookups outlast the delivery deadline', async () => {
  const wake = setup();
  try {
    wake.receive('slow');
    wake.advance(3499);
    expect(wake.sent).toEqual([]);
    wake.advance(1);
    expect(wake.sent).toHaveLength(1);
    expect(wake.sent[0]).toMatchObject({ text: 'slow', author, room });
    expect(wake.sent[0]).not.toHaveProperty('sender');
    expect(wake.sent[0]).not.toHaveProperty('channel');

    wake.calls[0].finish(ok(sender));
    wake.calls[1].finish(ok(channel));
    await settle();
    wake.advance(250);
    expect(wake.sent).toHaveLength(1);
  } finally { wake.close(); }
});

test('late lookups from a cleared conversation cannot deliver old wakes or evict fresh lookups', async () => {
  const wake = setup();
  try {
    wake.receive('old');
    wake.reset();
    expect(wake.calls.map(call => call.signal?.aborted)).toEqual([true, true]);
    wake.receive('fresh');
    wake.calls[0].finish({ ...ok(null), code: 1 });
    wake.calls[1].finish(ok({ name: 'Stale' }));
    await settle();
    wake.advance(0);
    expect(wake.sent).toEqual([]);

    wake.receive('also fresh');
    expect(wake.calls).toHaveLength(4);
    wake.calls[2].finish(ok(sender));
    wake.calls[3].finish(ok(channel));
    await settle();
    wake.advance(500);
    expect(wake.sent.map(({ text, sender, channel }) => [text, sender, channel])).toEqual([
      ['fresh', 'Alice', 'General'], ['also fresh', 'Alice', 'General'],
    ]);
  } finally { wake.close(); }
});
