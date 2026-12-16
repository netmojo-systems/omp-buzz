import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename } from 'node:path';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { approve, approved, keyPath, loadBinding, readKey, relayUrl, saveBinding, saveKey, type Binding } from './binding.ts';
import { folderChoice, freshName, identityChoices, rememberProject, type IdentityChoice } from './discovery.ts';
import { label, printable } from './notice.ts';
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

const oneLine = (text: string) => printable(text).replace(/\s+/g, ' ');

async function askToCreate(ctx: ExtensionContext, root: string, suggested: string): Promise<boolean | undefined> {
  ctx.ui.notify(`No Buzz identity is linked to ${oneLine(root)}.\nSuggested display name: ${suggested}`, 'info');
  for (;;) {
    const answer = (await ctx.ui.input('Create a new Buzz identity for this project? [Y/n]'))?.trim().toLowerCase();
    if (answer === undefined) return;
    if (answer === '' || answer === 'y' || answer === 'yes') return true;
    if (answer === 'n' || answer === 'no') return false;
    ctx.ui.notify('Enter Y to create an identity, n to use an existing one, or Esc to cancel.', 'info');
  }
}

async function pickIdentity(ctx: ExtensionContext): Promise<IdentityChoice | undefined> {
  const choices = identityChoices();
  const search = 'Search by label, key name, public key, or project folder…';
  let matches = choices;
  for (;;) {
    if (matches.length) {
      const rows = matches.map(({ name, label: display, agent, root }) =>
        `${display ? `${oneLine(display)} · ` : ''}${name} · ${agent.slice(0, 12)}…${root ? ` · ${oneLine(root)}` : ''}`);
      const row = await ctx.ui.select('Use an existing Buzz identity', [search, ...rows]);
      if (row === undefined) return;
      if (row !== search) return matches[rows.indexOf(row)];
    }
    const input = (await ctx.ui.input('Buzz identity: label, key name, public key, or project folder (Enter to list all)'))?.trim();
    if (input === undefined) return;
    const term = input.toLowerCase();
    matches = term ? choices.filter(choice =>
      [choice.label, choice.name, choice.agent].some(field => field?.toLowerCase().includes(term))) : choices;
    const folder = input ? folderChoice(input) : undefined;
    if (folder && !matches.some(choice => choice.root === folder.root && choice.agent === folder.agent && choice.name === folder.name)) {
      matches.unshift(folder);
    }
    if (matches.length === 1 && input) return matches[0];
    if (!matches.length && !await ctx.ui.confirm('No matching Buzz identity', 'Search again? Choose No or Esc to cancel.')) return;
  }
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
  const envOwner = process.env.OMP_BUZZ_OWNER?.trim().toLowerCase();
  const defaultOwner = envOwner && hexKey.test(envOwner) ? envOwner : undefined;
  const ownerInput = await ctx.ui.input('Buzz owner public key (hex)', defaultOwner);
  if (ownerInput === undefined) return;
  const owner = ownerInput.trim().toLowerCase() || defaultOwner || '';
  if (!hexKey.test(owner)) throw new Error('Use a 64-character hex owner public key.');
  const defaultLabel = oneLine(`${hostname().split('.')[0]}/${basename(root)}`);
  let selected: IdentityChoice | undefined;
  let reuse: boolean;
  if (name) {
    reuse = existsSync(keyPath(name));
  } else {
    const create = await askToCreate(ctx, root, defaultLabel);
    if (create === undefined) return;
    reuse = !create;
    if (create) name = freshName(defaultLabel);
    else {
      selected = await pickIdentity(ctx);
      if (!selected) return;
      name = selected.name;
    }
  }
  const suggested = selected?.label ? oneLine(selected.label) : defaultLabel;
  const displayName = await ctx.ui.input('Buzz display name (Enter for default)', suggested);
  if (displayName === undefined) return;
  const display = displayName.trim() || suggested;
  const key = reuse ? readKey(name) : undefined;
  const secret = key?.secret ?? generateSecretKey();
  let binding: Binding;
  try {
    const agent = key?.agent ?? getPublicKey(secret);
    if (selected && agent !== selected.agent) throw new Error('The local Buzz key does not match the selected identity.');
    if (agent === owner) throw new Error('Use a dedicated agent key, not the owner key.');
    binding = { name, relay, agent, owner, label: display };
    const operation = reuse ? 'Use existing' : 'Create';
    if (!await ctx.ui.confirm('Approve Buzz binding?', `${operation} identity ${name}\nDisplay name: ${oneLine(display)}\n${oneLine(root)}\n${relay}\nAgent: ${agent}\nOwner: ${owner}`)) return;
    if (!reuse) saveKey(name, secret, agent);
    saveBinding(root, binding);
    approve(root, binding);
    rememberProject(root);
  } finally { secret.fill(0); }
  if (inviteRelay) return binding;
  await showEnrollment(ctx, binding);
}
