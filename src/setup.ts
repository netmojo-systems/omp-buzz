import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename } from 'node:path';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { approve, approved, keyPath, loadBinding, readKey, relayUrl, saveBinding, saveKey, type Binding } from './binding.ts';
import { hexKey } from './relay.ts';

/** Show only public binding data; dismissing or editing the dialog has no effect. */
export async function showEnrollment(ctx: ExtensionContext, binding: Binding): Promise<void> {
  await ctx.ui.editor('Buzz enrollment — copy the public key or operator command', [
    `Identity: ${binding.name}`,
    `Relay: ${binding.relay}`,
    '',
    'Agent public key (hex):',
    binding.agent,
    '',
    'If this relay requires membership and the key is not admitted, send the public key to its operator.',
    'For a self-hosted Buzz relay, the operator runs this in the relay environment:',
    '',
    `buzz-admin add-member --role member --pubkey ${binding.agent}`,
    '',
    'Then run /buzz connect and check /buzz status. Private channels require separate access.',
  ].join('\n'));
}

export async function prepareBinding(ctx: ExtensionContext, root: string, name: string): Promise<Binding | undefined> {
  const existing = loadBinding(root);
  if (existing) {
    if (name && name !== existing.name) throw new Error(`This project is bound to ${existing.name}.`);
    const key = readKey(existing.name);
    key.secret.fill(0);
    if (key.agent !== existing.agent) throw new Error('The Buzz key does not match the project binding.');
    if (!approved(root, existing)) {
      if (!await ctx.ui.confirm('Approve Buzz binding?', `${root}\n${existing.relay}\nAgent: ${existing.agent}\nOwner: ${existing.owner}`)) return;
      approve(root, existing);
    }
    return existing;
  }
  const input = await ctx.ui.input('Buzz relay HTTPS or WSS URL');
  if (input === undefined) return;
  const relay = relayUrl(input).href;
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
  await showEnrollment(ctx, binding);
}
