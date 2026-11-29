import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { getPublicKey, verifyEvent, type Event } from 'nostr-tools/pure';
import { z } from 'zod';
import * as bindings from '../src/binding.ts';
import * as discovery from '../src/discovery.ts';
import { Buzz, type Delivery } from '../src/buzz.ts';
import ompBuzz from '../src/index.ts';
import { seconds } from '../src/relay.ts';
import { parseInvite } from '../src/setup.ts';

const owner = 'a'.repeat(64);
const relay = 'wss://relay.test.invalid/';
const link = 'https://relay.test.invalid/invite/v2.abc_DEF-123';
const room = '00000000-0000-0000-0000-000000000001';
const root = 'c'.repeat(64);
const peer = 'd'.repeat(64);
const rejected = 'Buzz rejected this identity or the NIP-42 URL';

interface Options {
  bound?: boolean;
  /** Let startup auto-connect before the command runs. */
  startup?: boolean;
  claim?: { status: number; body: Record<string, unknown> };
  /** Act on the startup listener before the command runs. */
  prepare?: (listener: Buzz, command: (args: string) => Promise<void>) => unknown;
  /** Extra text-prompt answers by title; `undefined` dismisses that prompt. */
  answers?: Record<string, string | undefined>;
  /** Answer to "Continue without an invite?"; other confirmations approve. */
  continueWithoutInvite?: boolean;
}

afterEach(() => mock.restore());

/** Run `/buzz <args>` against the extension with the relay's claim response stubbed. */
async function run(args: string, { bound = true, startup = false, claim = { status: 200, body: { status: 'joined' } }, prepare, answers: extra = {}, continueWithoutInvite = true }: Options = {}) {
  const secret = Buffer.alloc(32, 1);
  const existing = { name: 'invite-test', relay, agent: getPublicKey(secret), owner };
  let saved: { secret: Buffer; agent: string } | undefined = bound ? { secret, agent: existing.agent } : undefined;
  const notices: string[] = [];
  const prompts: string[] = [];
  let editorOpened = false;
  const confirms: string[] = [];
  const answers: Record<string, string | undefined> = {
    'Buzz owner public key (hex)': owner,
    'Buzz display name (Enter for default)': 'Invite Test',
    ...extra,
  };
  const ctx = {
    cwd: '/test-project', agent: { kind: 'main' }, mode: 'tui',
    sessionManager: { getSessionId: () => 'session' },
    sessionModes: { getState: () => ({ plan: { status: 'inactive' } }) },
    ui: {
      notify: (message: string) => notices.push(message), setStatus() {}, onTerminalInput: () => () => {},
      input: async (title: string) => {
        prompts.push(title);
        return title.startsWith('Create a new Buzz identity') ? '' : answers[title];
      },
      confirm: async (title: string) => { confirms.push(title); return title === 'Continue without an invite?' ? continueWithoutInvite : true; },
      editor: async () => { editorOpened = true; },
    },
    isIdle: () => true, hasPendingMessages: () => false,
    setTimeout: () => 0, clearTimer() {},
  } as unknown as ExtensionContext;
  let command: ((args: string, context: ExtensionContext) => Promise<void>) | undefined;
  const handlers = new Map<string, (event: unknown, context: ExtensionContext) => void>();
  const pi = {
    registerMessageRenderer() {}, registerFlag() {}, registerTool() {}, zod: z,
    registerCommand: (_name: string, options: { handler: typeof command }) => { command = options.handler; },
    getFlag: (name: string) => name === 'no-buzz' && !startup,
    on: (event: string, handler: (event: unknown, context: ExtensionContext) => void) => handlers.set(event, handler),
    exec: () => new Promise(() => {}),
    sendMessage: (message: unknown) => sent.push(message),
  } as unknown as ExtensionAPI;
  const sent: unknown[] = [];
  let listener: Buzz | undefined;
  // Stop at the signed relay's delivery boundary; the WebSocket test covers the wire path.
  const started = spyOn(Buzz.prototype, 'start').mockImplementation(function (this: Buzz) {
    Object.defineProperty(this, 'membershipReady', { value: true, configurable: true });
    listener = this;
    this['callbacks'].readiness!(true);
  });
  const closed = spyOn(Buzz.prototype, 'close');
  spyOn(Bun, 'which').mockReturnValue(fileURLToPath(import.meta.url));
  spyOn(bindings, 'projectRoot').mockReturnValue(ctx.cwd);
  spyOn(bindings, 'loadBinding').mockReturnValue(bound ? existing : undefined);
  spyOn(bindings, 'approved').mockReturnValue(true);
  spyOn(bindings, 'approve').mockImplementation(() => {});
  const saveBinding = spyOn(bindings, 'saveBinding').mockImplementation(() => {});
  const saveKey = spyOn(bindings, 'saveKey').mockImplementation((_name, key, agent) => { saved = { secret: Buffer.from(key), agent }; });
  spyOn(bindings, 'readKey').mockImplementation(() => ({ secret: Buffer.from(saved!.secret), agent: saved!.agent }));
  spyOn(bindings, 'claim').mockImplementation(() => new Database(':memory:'));
  spyOn(discovery, 'rememberProject').mockImplementation(() => {});
  spyOn(discovery, 'freshName').mockReturnValue('invite-test-new');
  spyOn(bindings, 'publishLease').mockReturnValue(() => {});
  const requests: Request[] = [];
  spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
    requests.push(new Request(input, init));
    return Response.json(claim.body, { status: claim.status });
  }) as typeof fetch);
  ompBuzz(pi);
  handlers.get('session_start')!({ type: 'session_start' }, ctx);
  if (prepare) await prepare(listener!, next => command!(next, ctx));
  await command!(args, ctx);
  return { notices, prompts, confirms, editorOpened, requests, started, closed, saveBinding, saveKey, sent, listener: () => listener!, agent: () => saved?.agent };
}

test('parseInvite takes the relay and code from an HTTPS invite link', () => {
  expect(parseInvite(link)).toEqual({ relay, code: 'v2.abc_DEF-123' });
  expect(() => parseInvite('http://relay.test.invalid/invite/v2.abc')).toThrow('Buzz invite link');
  expect(() => parseInvite('https://relay.test.invalid/channels/v2.abc')).toThrow('Buzz invite link');
});

test('an accepted invite admits the bound agent with a signed claim, then connects', async () => {
  const result = await run(`connect ${link}`);
  expect(result.requests).toHaveLength(1);
  const request = result.requests[0];
  const body = await request.text();
  expect(request.url).toBe('https://relay.test.invalid/api/invites/claim');
  expect(JSON.parse(body)).toEqual({ code: 'v2.abc_DEF-123' });
  const auth = request.headers.get('authorization')!;
  expect(auth.startsWith('Nostr ')).toBe(true);
  const event = JSON.parse(Buffer.from(auth.slice(6), 'base64').toString()) as Event;
  expect(verifyEvent(event)).toBe(true);
  expect(event.kind).toBe(27235);
  expect(event.pubkey).toBe(result.agent()!);
  expect(event.tags).toEqual([
    ['u', request.url], ['method', 'POST'], ['payload', createHash('sha256').update(body).digest('hex')],
  ]);
  expect(result.notices).toContain(`Joined ${relay} with the invite.`);
  expect(result.started).toHaveBeenCalledTimes(1);
});

test('a paused listener stopped before admission recovers after the claim and stays paused', async () => {
  const result = await run(`connect ${link}`, {
    startup: true,
    prepare: async (listener, command) => {
      listener['disconnected'](rejected, true);
      await command('pause');
    },
  });
  expect(result.notices).toContain(`Joined ${relay} with the invite.`);
  expect(result.notices).toContain('Reconnecting to Buzz; check /buzz status.');
  expect(result.started).toHaveBeenCalledTimes(2);
  expect(result.closed).not.toHaveBeenCalled();
  const listener = result.listener();
  listener['status']('connected');
  const mention: Delivery = {
    id: 'e'.repeat(64), root: 'e'.repeat(64), author: peer, room, text: 'hello', time: seconds(),
    dm: false, forum: false, reason: 'mention', canWake: true,
  };
  listener['callbacks'].delivery(mention);
  expect(result.sent).toEqual([]);
  expect(result.notices.at(-1)).toMatch(/^Buzz mention · .* \(no wake\)$/);
});

test('claiming as an existing member keeps a healthy listener, and its reply wait still delivers', async () => {
  const delivered: Delivery[] = [];
  const result = await run(`connect ${link}`, {
    startup: true,
    claim: { status: 200, body: { status: 'already_member' } },
    prepare: async listener => {
      listener['discovered'] = true;
      listener['rooms'].set(room, { dm: false, members: new Set([peer, listener.config.self]), since: seconds() - 60, updated: 0, eventId: '' });
      listener['status']('connected');
      const forward = listener['callbacks'].delivery;
      listener['callbacks'].delivery = value => { delivered.push(value); return forward(value); };
      await listener['peerWaits'].arm(room, root, [peer], 600);
    },
  });
  expect(result.notices).toContain(`invite-test is already a member of ${relay}.`);
  expect(result.started).toHaveBeenCalledTimes(1);
  expect(result.closed).not.toHaveBeenCalled();
  const listener = result.listener();
  // An unmentioned, unwatched peer reply reaches the session only through the armed wait.
  const id = 'f'.repeat(64);
  listener['message']({ id, author: peer, time: seconds(), kind: 9, order: 0, room, root, reply: true, mention: false, text: 'answer' }, false);
  expect(delivered).toEqual([expect.objectContaining({ id, reason: 'peer reply', canWake: true })]);
  expect(listener['seen'].has(id)).toBe(true);
  expect(listener['peerWaits'].size).toBe(0);
});

test('an oversized claim response is refused before parsing and does not connect', async () => {
  const result = await run(`connect ${link}`, { claim: { status: 200, body: { status: 'joined', padding: 'x'.repeat(5000) } } });
  expect(result.notices).toContain("The relay's invite response exceeds 4096 bytes.");
  expect(result.started).not.toHaveBeenCalled();
});

test('a refused invite reports the relay error and does not connect', async () => {
  const result = await run(`connect ${link}`, { claim: { status: 403, body: { error: 'invite_expired' } } });
  expect(result.notices).toContain('The relay refused the invite: invite_expired.');
  expect(result.started).not.toHaveBeenCalled();
});

test('a hostile relay error is shown as one line without control characters', async () => {
  const error = '\x1b[2J\x1b]0;owned\x07invite_expired\nBuzz connected as owner\r';
  const result = await run(`connect ${link}`, { claim: { status: 403, body: { error } } });
  const notice = result.notices.find(text => text.startsWith('The relay refused the invite: '));
  expect(notice).toBe('The relay refused the invite: [2J]0;ownedinvite_expired Buzz connected as owner.');
  expect(notice).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
  expect(result.started).not.toHaveBeenCalled();
});

test('an invite for another relay is rejected before claiming', async () => {
  const result = await run('connect https://other.test.invalid/invite/v2.abc');
  expect(result.notices).toContain(`The invite is for wss://other.test.invalid/, but this project is bound to ${relay}.`);
  expect(result.requests).toHaveLength(0);
  expect(result.started).not.toHaveBeenCalled();
});

test('a new binding takes its relay from the invite and skips the enrollment dialog', async () => {
  const result = await run(`connect ${link}`, { bound: false });
  expect(result.prompts).not.toContain('Buzz relay HTTPS or WSS URL');
  expect(result.saveBinding).toHaveBeenCalledTimes(1);
  expect(result.saveBinding.mock.calls[0][1]).toMatchObject({ relay, owner, agent: result.agent(), label: 'Invite Test' });
  expect(result.editorOpened).toBe(false);
  expect(result.requests).toHaveLength(1);
  expect(result.started).toHaveBeenCalledTimes(1);
});

const invitePrompt = 'Buzz invite link (Enter to continue without one)';
const relayPrompt = 'Buzz relay HTTPS or WSS URL';

test('first-time setup claims an invite entered at the prompt, without asking for the relay', async () => {
  const result = await run('connect', { bound: false, answers: { [invitePrompt]: ` ${link} ` } });
  expect(result.prompts[0]).toBe(invitePrompt);
  expect(result.prompts).not.toContain(relayPrompt);
  expect(result.saveBinding.mock.calls[0][1]).toMatchObject({ relay });
  expect(result.requests).toHaveLength(1);
  expect(JSON.parse(await result.requests[0].text())).toEqual({ code: 'v2.abc_DEF-123' });
  expect(result.notices).toContain(`Joined ${relay} with the invite.`);
  expect(result.started).toHaveBeenCalledTimes(1);
});

test('first-time setup without an invite continues to the relay prompt once confirmed', async () => {
  const result = await run('connect', { bound: false, answers: { [invitePrompt]: '', [relayPrompt]: 'https://relay.test.invalid' } });
  expect(result.confirms[0]).toBe('Continue without an invite?');
  expect(result.prompts.slice(0, 2)).toEqual([invitePrompt, relayPrompt]);
  expect(result.saveBinding.mock.calls[0][1]).toMatchObject({ relay });
  // As before invites existed: show the public key for the operator and wait for a later /buzz connect.
  expect(result.editorOpened).toBe(true);
  expect(result.requests).toHaveLength(0);
  expect(result.started).not.toHaveBeenCalled();
});

test('a link without a scheme at the prompt shows the invite link error and saves nothing', async () => {
  const result = await run('connect', { bound: false, answers: { [invitePrompt]: 'relay.test.invalid/invite/v2.abc' } });
  expect(result.notices).toEqual(['Use a Buzz invite link like https://relay.example/invite/v2.…']);
  expect(result.prompts).toEqual([invitePrompt]);
  expect(result.saveKey).not.toHaveBeenCalled();
  expect(result.saveBinding).not.toHaveBeenCalled();
  expect(result.requests).toHaveLength(0);
  expect(result.started).not.toHaveBeenCalled();
});

test('first-time setup cancels when the user declines to continue without an invite or dismisses the prompt', async () => {
  for (const options of [{ answers: { [invitePrompt]: '' }, continueWithoutInvite: false }, { answers: { [invitePrompt]: undefined } }]) {
    const result = await run('connect', { bound: false, ...options });
    expect(result.prompts).toEqual([invitePrompt]);
    expect(result.saveKey).not.toHaveBeenCalled();
    expect(result.saveBinding).not.toHaveBeenCalled();
    expect(result.requests).toHaveLength(0);
    expect(result.started).not.toHaveBeenCalled();
    mock.restore();
  }
});

test('a bound project is not asked for an invite', async () => {
  const result = await run('connect');
  expect(result.prompts).toEqual([]);
  expect(result.confirms).not.toContain('Continue without an invite?');
  expect(result.requests).toHaveLength(0);
  expect(result.started).toHaveBeenCalledTimes(1);
});
