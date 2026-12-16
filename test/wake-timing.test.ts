import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { fileURLToPath } from 'node:url';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { z } from 'zod';
import * as bindings from '../src/binding.ts';
import * as discovery from '../src/discovery.ts';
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

function setup({ noBuzz = false, approved = true, binding = identity }: { noBuzz?: boolean; approved?: boolean; binding?: bindings.Binding } = {}) {
  let command: ((args: string, context: ExtensionContext) => Promise<void>) | undefined;
  const handlers = new Map<string, (event: unknown, context: ExtensionContext) => void>();
  const calls: { args: string[]; signal?: AbortSignal; finish: (result: CliResult) => void }[] = [];
  const sent: Record<string, unknown>[] = [];
  const notices: string[] = [];
  const statuses: (string | undefined)[] = [];
  let planStatus: 'inactive' | 'active' = 'inactive';
  let now = 1_000_000;
  let sessionId = 'first';
  let nextTimer = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const ctx = {
    cwd: '/test-project', agent: { kind: 'main' }, mode: 'tui',
    sessionManager: { getSessionId: () => sessionId },
    sessionModes: { getState: () => ({ plan: { status: planStatus } }) },
    ui: {
      notify: (message: string) => notices.push(message),
      setStatus: (_key: string, text: string | undefined) => statuses.push(text),
    },
    isIdle: () => true, hasPendingMessages: () => false,
    setTimeout(run: () => void, ms: number) {
      const id = ++nextTimer;
      timers.set(id, { at: now + ms, run });
      return id;
    },
    clearTimer: (id: number) => timers.delete(id),
  } as unknown as ExtensionContext;
  const pi = {
    registerMessageRenderer() {}, registerFlag() {}, registerTool() {}, zod: z,
    registerCommand: (_name: string, options: { handler: typeof command }) => { command = options.handler; },
    getFlag: (name: string) => name === 'no-buzz' && noBuzz ? true : undefined,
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
  let buzz: Buzz;
  // Start at the signed relay's delivery boundary; the WebSocket test covers the wire path.
  const started = spyOn(Buzz.prototype, 'start').mockImplementation(function (this: Buzz) {
    Object.defineProperty(this, 'membershipReady', { value: true, configurable: true });
    buzz = this;
    relay = this['callbacks'];
    relay.readiness!(true);
  });
  spyOn(Buzz.prototype, 'eligible').mockReturnValue(true);
  spyOn(Buzz.prototype, 'autoWatch').mockImplementation(() => {});
  spyOn(Bun, 'which').mockReturnValue(fileURLToPath(import.meta.url));
  spyOn(bindings, 'projectRoot').mockReturnValue(ctx.cwd);
  const loadBinding = spyOn(bindings, 'loadBinding').mockReturnValue(binding);
  spyOn(bindings, 'approved').mockReturnValue(approved);
  spyOn(bindings, 'readKey').mockReturnValue({ secret: Buffer.alloc(32), agent: identity.agent });
  spyOn(bindings, 'claim').mockImplementation(() => new Database(':memory:'));
  spyOn(discovery, 'rememberProject').mockImplementation(() => {});
  spyOn(bindings, 'publishLease').mockReturnValue(() => {});
  spyOn(Date, 'now').mockImplementation(() => now);
  ompBuzz(pi);
  event('session_start');

  return {
    calls, sent, notices, statuses, started,
    setPlan(active: boolean) { planStatus = active ? 'active' : 'inactive'; },
    command: (args: string) => command!(args, ctx),
    connected() { buzz['status']('connected'); },
    /** The relay refuses the key, as it does before an operator admits it. */
    reject() { buzz['disconnected']('Buzz rejected this identity or the NIP-42 URL', true); },
    /** Change the project binding that later commands load and approve. */
    useBinding(next: bindings.Binding) { loadBinding.mockReturnValue(next); },
    receive(text: string, overrides: Partial<Delivery> = {}) {
      const delivery: Delivery = {
        id: text, root: text, author, room, text, time: Math.floor(now / 1000) + 1,
        dm: false, forum: false, reason: 'mention', canWake: true, ...overrides,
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
    expect(wake.notices).toEqual([expect.stringMatching(/^Buzz connected as test; .*0 pending; wakes enabled$/)]);
    expect(wake.calls).toEqual([]);
  } finally { wake.close(); }
});

test('--no-buzz skips the startup connection', () => {
  const wake = setup({ noBuzz: true });
  try {
    expect(wake.started).not.toHaveBeenCalled();
    expect(wake.notices).toEqual([]);
  } finally { wake.close(); }
});

test('startup refuses a binding this project has not approved', () => {
  const wake = setup({ approved: false });
  try {
    expect(wake.started).not.toHaveBeenCalled();
    expect(wake.notices).toEqual(['Buzz did not connect: Run /buzz connect to approve this project binding first.']);
  } finally { wake.close(); }
});

test('an explicit /buzz connect sends the owner a DM once connected', async () => {
  const wake = setup({ noBuzz: true });
  try {
    await wake.command('connect');
    expect(wake.started).toHaveBeenCalledTimes(1);
    wake.connected();
    await settle();
    expect(wake.calls.map(call => call.args)).toEqual([['dms', 'open', '--pubkey', author]]);
  } finally { wake.close(); }
});

test('an explicit /buzz connect recovers a listener stopped by rejection, keeping pause', async () => {
  const wake = setup();
  try {
    wake.reject();
    await wake.command('pause');
    await wake.command('connect');
    expect(wake.started).toHaveBeenCalledTimes(2);
    expect(wake.notices).not.toContain('Buzz already has a listener.');
    expect(wake.notices).toContain('Reconnecting to Buzz; check /buzz status.');
    wake.connected();
    expect(wake.notices.at(-1)).toMatch(/^Buzz connected as test; .*; paused$/);
    wake.receive('mention');
    await settle();
    wake.advance(1000);
    expect(wake.sent).toEqual([]);
    expect(wake.notices.at(-1)).toMatch(/^Buzz mention · .* \(no wake: paused, \/buzz resume\)$/);
  } finally { wake.close(); }
});

test('pause shows status, names the skip reason, and resume restores status and wakes', async () => {
  const wake = setup();
  try {
    wake.connected();
    expect(wake.statuses.at(-1)).toBe('Buzz: connected');
    await wake.command('pause');
    expect(wake.statuses.at(-1)).toBe('Buzz: wakes paused (/buzz resume)');
    wake.receive('while-paused');
    expect(wake.notices.at(-1)).toMatch(/^Buzz mention · .* \(no wake: paused, \/buzz resume\)$/);
    expect(wake.sent).toEqual([]);
    await wake.command('resume');
    expect(wake.statuses.at(-1)).toBe('Buzz: connected');
    // Right after resume, messages with time < suppressUntil are skipped as before reset.
    wake.receive('during-suppress', { time: Math.floor(Date.now() / 1000) });
    expect(wake.notices.at(-1)).toMatch(/^Buzz mention · .* \(no wake: before reset\)$/);
    wake.advance(2000);
    wake.receive('after-resume');
    await settle();
    wake.calls[0].finish(ok(sender));
    wake.calls[1].finish(ok(channel));
    await settle();
    wake.advance(500);
    expect(wake.sent.map(item => item.text)).toEqual(['after-resume']);
    wake.setPlan(true);
    wake.receive('in-plan');
    expect(wake.notices.at(-1)).toMatch(/^Buzz mention · .* \(no wake: plan mode\)$/);
    wake.setPlan(false);
    wake.receive('ineligible', { canWake: false });
    expect(wake.notices.at(-1)).toMatch(/^Buzz mention · .* \(no wake: not allowed to wake\)$/);
  } finally { wake.close(); }
});

test('an explicit /buzz connect does not restart a stopped listener after the owner changed', async () => {
  const wake = setup();
  try {
    wake.reject();
    wake.useBinding({ ...identity, owner: 'e'.repeat(64) });
    await wake.command('connect');
    expect(wake.started).toHaveBeenCalledTimes(1);
    expect(wake.notices).toContain('The Buzz binding changed since this listener started. Run /buzz disconnect, then /buzz connect.');
    wake.connected();
    await settle();
    expect(wake.calls).toEqual([]);
  } finally { wake.close(); }
});

test('/buzz status shows the saved label and updates after /buzz label', async () => {
  const wake = setup({ noBuzz: true });
  const saveLabel = spyOn(bindings, 'saveLabel').mockImplementation(() => {});
  try {
    wake.useBinding({ ...identity, label: 'Hume/buzz' });
    await wake.command('connect');
    wake.connected();
    expect(wake.notices.at(-1)).toMatch(/^Buzz connected as Hume\/buzz; .*0 pending; wakes enabled$/);
    await settle();
    // Finish the connect announcement's profile check + DM open + DM send
    wake.calls.shift()!.finish(ok([{ pubkey: identity.agent, display_name: 'Hume/buzz' }]));
    await settle();
    wake.calls.shift()!.finish(ok({ accepted: true, dm_id: room }));
    await settle();
    wake.calls.shift()!.finish(ok({ accepted: true }));
    await settle();

    const update = wake.command('label Hume/renamed');
    await settle();
    wake.calls.shift()!.finish(ok({ accepted: true }));
    await settle();
    wake.calls.shift()!.finish(ok([{ pubkey: identity.agent, display_name: 'Hume/renamed' }]));
    await update;
    expect(saveLabel).toHaveBeenCalledTimes(1);
    expect(wake.notices.at(-1)).toBe('Buzz display name updated to Hume/renamed.');

    await wake.command('status');
    expect(wake.notices.at(-1)).toMatch(/^Buzz connected as Hume\/renamed; .*0 pending; wakes enabled$/);
  } finally { wake.close(); }
});

test('bare /buzz label prints the live relay display name when connected', async () => {
  const wake = setup();
  try {
    wake.connected();
    const lookup = wake.command('label');
    await settle();
    expect(wake.calls.at(-1)?.args).toEqual(['users', 'get', '--pubkey', identity.agent]);
    wake.calls.pop()!.finish(ok([{ pubkey: identity.agent, display_name: 'Hume/buzz' }]));
    await lookup;
    expect(wake.notices.at(-1)).toBe('Buzz display name: Hume/buzz.');
  } finally { wake.close(); }
});

test('bare /buzz label falls back to the saved binding label when disconnected', async () => {
  const wake = setup({ noBuzz: true });
  try {
    wake.useBinding({ ...identity, label: 'Hume/buzz' });
    await wake.command('label');
    expect(wake.notices.at(-1)).toBe('Buzz is not connected; saved project label is Hume/buzz.');
  } finally { wake.close(); }
});

test('sanitizes control characters from .omp/buzz.json labels in /buzz status and bare /buzz label', async () => {
  const dirty = 'Hume\x1b]52;c;YmFk\x07\n/buzz\x1b[2J';
  const wake = setup({ binding: { ...identity, label: dirty } });
  try {
    wake.connected();
    await wake.command('status');
    expect(wake.notices.at(-1)).not.toContain('\x1b');
    expect(wake.notices.at(-1)).not.toContain('\x07');
    expect(wake.notices.at(-1)).toMatch(/^Buzz connected as Hume\]52;c;YmFk \/buzz\[2J;/);

    const lookup = wake.command('label');
    await settle();
    wake.calls.pop()!.finish(ok([{ pubkey: identity.agent, display_name: '' }]));
    await lookup;
    expect(wake.notices.at(-1)).not.toContain('\x1b');
    expect(wake.notices.at(-1)).toBe('No Buzz display name is set on the relay; saved project label is Hume]52;c;YmFk /buzz[2J.');
  } finally { wake.close(); }

  const offline = setup({ noBuzz: true });
  try {
    offline.useBinding({ ...identity, label: dirty });
    await offline.command('label');
    expect(offline.notices.at(-1)).not.toContain('\x1b');
    expect(offline.notices.at(-1)).toBe('Buzz is not connected; saved project label is Hume]52;c;YmFk /buzz[2J.');
  } finally { offline.close(); }
});

test('bare /buzz label preserves display names longer than 64 characters', async () => {
  const longName = 'Hume/' + 'a'.repeat(80);
  const wake = setup();
  try {
    wake.connected();
    const lookup = wake.command('label');
    await settle();
    wake.calls.pop()!.finish(ok([{ pubkey: identity.agent, display_name: longName }]));
    await lookup;
    expect(wake.notices.at(-1)).toBe(`Buzz display name: ${longName}.`);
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
