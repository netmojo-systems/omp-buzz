import { expect, test } from 'bun:test';
import { announceConnection } from '../src/announce.ts';

const binding = { name: 'test-agent', label: 'host/Project', relay: 'wss://relay.example.org/', agent: 'a'.repeat(64), owner: 'b'.repeat(64) };
const dmId = '00000000-0000-0000-0000-000000000001';

for (const [scenario, current, fail, update] of [
  ['new profile', undefined, false, true],
  ['outdated profile', 'Old name', false, true],
  ['matching profile', binding.label, false, false],
  ['rejected profile update', undefined, true, true],
] as const) {
  test(`${scenario}: synchronize before the owner DM and do not block it on a profile error`, async () => {
    const calls: string[][] = [];
    const warnings: string[] = [];
    await announceConnection(binding, new AbortController().signal, async (_signal, ...args) => {
      calls.push(args);
      if (args[1] === 'get') return current ? [{ pubkey: binding.agent, display_name: current }] : [];
      if (args[1] === 'set-profile' && fail) throw new Error('profile rejected');
      return { dm_id: dmId };
    }, message => warnings.push(message));
    expect(calls).toEqual([
      ['users', 'get', '--pubkey', binding.agent],
      ...(update ? [['users', 'set-profile', '--name=host/Project']] : []),
      ['dms', 'open', '--pubkey', binding.owner],
      ['messages', 'send', '--channel', dmId, '--content', 'host/Project connected to Buzz from omp. You can reply here to reach this session.'],
    ]);
    expect(warnings).toHaveLength(fail ? 1 : 0);
  });
}
