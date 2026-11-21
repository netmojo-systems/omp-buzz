import type { Binding } from './binding.ts';

type BuzzCall = (signal: AbortSignal, ...args: string[]) => Promise<unknown>;

/** Match the display name on the requested identity, not another lookup row. */
export function profileHasLabel(profiles: unknown, agent: string, label: string): boolean {
  if (!Array.isArray(profiles)) throw new Error('Unexpected Buzz profile response');
  return profiles.some((profile: unknown) => profile !== null && typeof profile === 'object' &&
    'pubkey' in profile && profile.pubkey === agent && 'display_name' in profile && profile.display_name === label);
}

/** Synchronize the display name before notifying the owner, without making it a prerequisite. */
export async function announceConnection(
  binding: Binding,
  signal: AbortSignal,
  buzz: BuzzCall,
  warn: (message: string) => void,
): Promise<void> {
  if (binding.label) {
    const profileSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    try {
      const profiles = await buzz(profileSignal, 'users', 'get', '--pubkey', binding.agent);
      if (!profileHasLabel(profiles, binding.agent, binding.label)) {
        await buzz(profileSignal, 'users', 'set-profile', `--name=${binding.label}`);
      }
    } catch {
      if (!signal.aborted) warn('Buzz connected, but could not set the display name. Use /buzz label to try again.');
    }
  }
  if (signal.aborted) return;
  const dmSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const dm = await buzz(dmSignal, 'dms', 'open', '--pubkey', binding.owner);
  if (!dm || typeof dm !== 'object' || !('dm_id' in dm) || typeof dm.dm_id !== 'string' ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(dm.dm_id)) throw new Error('Missing Buzz DM channel');
  if (dmSignal.aborted) return;
  await buzz(dmSignal, 'messages', 'send', '--channel', dm.dm_id, '--content', `${binding.label ?? binding.name} connected to Buzz from omp. You can reply here to reach this session.`);
}
