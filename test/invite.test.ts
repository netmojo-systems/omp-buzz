import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { getPublicKey, verifyEvent, type Event } from 'nostr-tools/pure';
import { z } from 'zod';
import * as bindings from '../src/binding.ts';
import { Buzz } from '../src/buzz.ts';
import ompBuzz from '../src/index.ts';
import { parseInvite } from '../src/setup.ts';

const owner = 'a'.repeat(64);
const relay = 'wss://relay.test.invalid/';
const link = 'https://relay.test.invalid/invite/v2.abc_DEF-123';

afterEach(() => mock.restore());

/** Run `/buzz <args>` against the extension with the relay's claim response stubbed. */
async function run(args: string, { bound = true, startup = false, claim = { status: 200, body: { status: 'joined' } as Record<string, unknown> } } = {}) {
  const secret = Buffer.alloc(32, 1);
  const existing = { name: 'invite-test', relay, agent: getPublicKey(secret), owner };
  let saved: { secret: Buffer; agent: string } | undefined = bound ? { secret, agent: existing.agent } : undefined;
  const notices: string[] = [];
  const prompts: string[] = [];
  let editorOpened = false;
  const answers: Record<string, string> = {
    'Buzz owner public key (hex)': owner,
    'Buzz display name (Enter for default)': 'Invite Test',
    'Buzz identity name': `invite-test-${process.pid}-${Date.now()}`,
  };
  const ctx = {
    cwd: '/test-project', agent: { kind: 'main' }, mode: 'tui',
    sessionManager: { getSessionId: () => 'session' },
    sessionModes: { getState: () => ({ plan: { status: 'inactive' } }) },
    ui: {
      notify: (message: string) => notices.push(message), setStatus() {}, onTerminalInput: () => () => {},
      input: async (title: string) => { prompts.push(title); return answers[title]; },
      select: async () => 'Create key',
      confirm: async () => true,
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
    sendMessage() {},
  } as unknown as ExtensionAPI;
  const started = spyOn(Buzz.prototype, 'start').mockImplementation(() => {});
  spyOn(Bun, 'which').mockReturnValue(fileURLToPath(import.meta.url));
  spyOn(bindings, 'projectRoot').mockReturnValue(ctx.cwd);
  spyOn(bindings, 'loadBinding').mockReturnValue(bound ? existing : undefined);
  spyOn(bindings, 'approved').mockReturnValue(true);
  spyOn(bindings, 'approve').mockImplementation(() => {});
  const saveBinding = spyOn(bindings, 'saveBinding').mockImplementation(() => {});
  spyOn(bindings, 'saveKey').mockImplementation((_name, key, agent) => { saved = { secret: Buffer.from(key), agent }; });
  spyOn(bindings, 'readKey').mockImplementation(() => ({ secret: Buffer.from(saved!.secret), agent: saved!.agent }));
  spyOn(bindings, 'claim').mockImplementation(() => new Database(':memory:'));
  spyOn(bindings, 'publishLease').mockReturnValue(() => {});
  const requests: Request[] = [];
  spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
    requests.push(new Request(input, init));
    return Response.json(claim.body, { status: claim.status });
  }) as typeof fetch);
  ompBuzz(pi);
  handlers.get('session_start')!({ type: 'session_start' }, ctx);
  await command!(args, ctx);
  return { notices, prompts, editorOpened, requests, started, saveBinding, agent: () => saved?.agent };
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

test('an invite replaces the listener startup opened before the key was admitted', async () => {
  const result = await run(`connect ${link}`, { startup: true });
  expect(result.notices).toContain(`Joined ${relay} with the invite.`);
  expect(result.notices).not.toContain('Buzz already has a listener.');
  expect(result.started).toHaveBeenCalledTimes(2);
});

test('a refused invite reports the relay error and does not connect', async () => {
  const result = await run(`connect ${link}`, { claim: { status: 403, body: { error: 'invite_expired' } } });
  expect(result.notices).toContain('The relay refused the invite: invite_expired.');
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
