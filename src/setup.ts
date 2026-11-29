import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename } from 'node:path';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { approve, approved, keyPath, loadBinding, readKey, relayUrl, saveBinding, saveKey, type Binding } from './binding.ts';
import { label } from './notice.ts';
import { hexKey, seconds } from './relay.ts';

export interface Invite { relay: string; code: string }

/** Split a Buzz invite link (`https://relay.example/invite/<code>`) into its relay and code. */
export function parseInvite(link: string): Invite {
  const url = URL.parse(link);
  const code = url?.pathname.match(/^\/invite\/([^/]+)\/?$/)?.[1];
  if (url?.protocol !== 'https:' || !code) throw new Error('Use a Buzz invite link like https://relay.example/invite/v2.…');
  return { relay: relayUrl(url.origin).href, code };
}

/** First-time setup offers an invite. `undefined` cancels setup; `null` continues without an invite. */
export async function askForInvite(ctx: ExtensionContext): Promise<Invite | null | undefined> {
  const link = (await ctx.ui.input('Buzz invite link (Enter to continue without one)'))?.trim();
  if (link === undefined) return;
  if (link) return parseInvite(link);
  const proceed = await ctx.ui.confirm('Continue without an invite?',
    "Without an invite, a relay operator must add this agent's public key to the Buzz server before it can connect. Continue?");
  return proceed ? null : undefined;
}

/** The claim result is a few short fields; refuse anything larger before parsing it. */
const MAX_CLAIM_RESPONSE = 4096;

async function cappedJson(response: Response): Promise<Record<string, unknown>> {
  if (!response.body) return {};
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_CLAIM_RESPONSE) throw new Error(`The relay's invite response exceeds ${MAX_CLAIM_RESPONSE} bytes.`);
      chunks.push(value);
    }
  } finally { await reader.cancel(); }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return value && typeof value === 'object' ? value as Record<string, unknown> : {};
  } catch { return {}; }
}

/** Admit the agent key: NIP-98 proves the agent signed, and the invite code proves an admin approved it. */
export async function claimInvite(binding: Binding, code: string): Promise<string> {
  const url = new URL('/api/invites/claim', binding.relay);
  url.protocol = 'https:';
  const body = JSON.stringify({ code });
  const key = readKey(binding.name);
  let authorization: string;
  try {
    if (key.agent !== binding.agent) throw new Error('The Buzz key does not match the project binding.');
    const event = finalizeEvent({
      kind: 27235,
      created_at: seconds(),
      content: '',
      tags: [['u', url.href], ['method', 'POST'], ['payload', createHash('sha256').update(body).digest('hex')]],
    }, key.secret);
    authorization = `Nostr ${Buffer.from(JSON.stringify(event)).toString('base64')}`;
  } finally { key.secret.fill(0); }
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: authorization, 'Content-Type': 'application/json' },
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  const result = await cappedJson(response);
  if (response.ok && result.status === 'joined') return `Joined ${binding.relay} with the invite.`;
  if (response.ok && result.status === 'already_member') return `${binding.name} is already a member of ${binding.relay}.`;
  // Any relay can sit behind an invite link, so its error text is untrusted terminal output.
  throw new Error(`The relay refused the invite: ${label(result.error) ?? `HTTP ${response.status}`}.`);
}

/** Show only public binding data; dismissing or editing the dialog has no effect. */
export async function showEnrollment(ctx: ExtensionContext, binding: Binding): Promise<void> {
  await ctx.ui.editor('Buzz enrollment — copy the public key or operator command', [
    `Identity: ${binding.name}`,
    `Relay: ${binding.relay}`,
    '',
    'Agent public key (hex):',
    binding.agent,
    '',
    'If this relay requires membership and the key is not admitted, either:',
    '',
    '- Ask a relay owner or admin for an invite link (Buzz Desktop: Settings → Membership → Invite),',
    '  then run: /buzz connect <invite link>',
    '',
    '- Or send the public key to the relay operator. For a self-hosted relay, buzz-admin lives inside',
    '  the relay container; the operator runs this on the relay host, next to its compose.yml:',
    '',
    `  docker compose exec relay buzz-admin add-member --role member --pubkey ${binding.agent}`,
    '  Then run /buzz connect.',
    '',
    'Check /buzz status afterwards. Private channels require separate access.',
  ].join('\n'));
}

/** Load or create the project binding. With an invite relay, skip the relay prompt and the enrollment dialog. */
export async function prepareBinding(ctx: ExtensionContext, root: string, name: string, inviteRelay?: string): Promise<Binding | undefined> {
  const existing = loadBinding(root);
  if (existing) {
    if (name && name !== existing.name) throw new Error(`This project is bound to ${existing.name}.`);
    if (inviteRelay && inviteRelay !== existing.relay) throw new Error(`The invite is for ${inviteRelay}, but this project is bound to ${existing.relay}.`);
    const key = readKey(existing.name);
    key.secret.fill(0);
    if (key.agent !== existing.agent) throw new Error('The Buzz key does not match the project binding.');
    if (!approved(root, existing)) {
      if (!await ctx.ui.confirm('Approve Buzz binding?', `${root}\n${existing.relay}\nAgent: ${existing.agent}\nOwner: ${existing.owner}`)) return;
      approve(root, existing);
    }
    return existing;
  }
  let relay = inviteRelay;
  if (!relay) {
    const input = await ctx.ui.input('Buzz relay HTTPS or WSS URL');
    if (input === undefined) return;
    relay = relayUrl(input).href;
  }
  const owner = (await ctx.ui.input('Buzz owner public key (hex)'))?.trim().toLowerCase();
  if (owner === undefined) return;
  if (!hexKey.test(owner)) throw new Error('Use a 64-character hex owner public key.');
  const defaultLabel = `${hostname().split('.')[0]}/${basename(root)}`;
  const displayName = await ctx.ui.input('Buzz display name (Enter for default)', defaultLabel);
  if (displayName === undefined) return;
  const label = displayName.trim() || defaultLabel;
  const action = await ctx.ui.select('Buzz identity', ['Select existing key', 'Create key']);
  if (!action) return;
  const chosen = name || (await ctx.ui.input('Buzz identity name'))?.trim();
  if (!chosen) return;
  const path = keyPath(chosen);
  const reuse = action === 'Select existing key' || existsSync(path);
  const key = reuse ? readKey(chosen) : undefined;
  const secret = key?.secret ?? generateSecretKey();
  let binding: Binding;
  try {
    const agent = key?.agent ?? getPublicKey(secret);
    if (agent === owner) throw new Error('Use a dedicated agent key, not the owner key.');
    binding = { name: chosen, relay, agent, owner, label };
    const operation = reuse ? 'Use existing' : 'Create';
    if (!await ctx.ui.confirm('Approve Buzz binding?', `${operation} identity ${chosen}\nDisplay name: ${label}\n${root}\n${relay}\nAgent: ${agent}\nOwner: ${owner}`)) return;
    if (!reuse) saveKey(chosen, secret, agent);
    saveBinding(root, binding);
    approve(root, binding);
  } finally { secret.fill(0); }
  if (inviteRelay) return binding;
  await showEnrollment(ctx, binding);
}
