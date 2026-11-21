import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { existsSync } from 'node:fs';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { approve, approved, keyPath, loadBinding, readKey, relayUrl, saveBinding, saveKey, type Binding } from './binding.ts';
import { hexKey } from './relay.ts';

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
  const action = await ctx.ui.select('Buzz identity', ['Select existing key', 'Create key']);
  if (!action) return;
  const chosen = name || (await ctx.ui.input('Buzz identity name'))?.trim();
  if (!chosen) return;
  const path = keyPath(chosen);
  const reuse = action === 'Select existing key' || existsSync(path);
  const key = reuse ? readKey(chosen) : undefined;
  const secret = key?.secret ?? generateSecretKey();
  try {
    const agent = key?.agent ?? getPublicKey(secret);
    if (agent === owner) throw new Error('Use a dedicated agent key, not the owner key.');
    const binding = { name: chosen, relay, agent, owner };
    const operation = reuse ? 'Use existing' : 'Create';
    if (!await ctx.ui.confirm('Approve Buzz binding?', `${operation} identity ${chosen}\n${root}\n${relay}\nAgent: ${agent}\nOwner: ${owner}`)) return;
    if (!reuse) saveKey(chosen, secret, agent);
    saveBinding(root, binding);
    approve(root, binding);
    ctx.ui.notify(`Buzz identity ${chosen}: ${agent}. Have the operator admit this public key, then run /buzz connect.`, 'info');
  } finally { secret.fill(0); }
}
