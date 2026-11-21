#!/usr/bin/env -S bun --no-env-file
import { spawn } from 'node:child_process';
import { liveLease, readKey } from './binding.ts';

async function run() {
  const args = process.argv.slice(2);
  if (args.some(arg => /^--(?:relay|private-key|auth-tag|federated-identity-(?:token|adapter))(?:=|$)/.test(arg))) {
    throw new Error('Buzz identity and relay options are set by the live session.');
  }
  if (args[0] === 'auth') throw new Error('Desktop credential management is not available through this wrapper.');
  const id = process.env.PI_SESSION_ID;
  if (!id) throw new Error('Run this wrapper from a connected omp session.');
  const { binding, cli, generation } = liveLease(id);
  const key = readKey(binding.name);
  try {
    if (key.agent !== binding.agent) throw new Error('The Buzz key does not match the live binding.');
    const current = liveLease(id);
    if (current.generation !== generation) throw new Error('The Buzz connection changed; try again.');
    if (args.includes('auth') && args.includes('desktop')) throw new Error('Desktop credential management is not available through this wrapper.');
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('BUZZ_')));
    env.BUZZ_PRIVATE_KEY = key.secret.toString('hex');
    env.BUZZ_RELAY_URL = binding.relay.replace(/^wss:/, 'https:');
    const child = spawn(cli, args, { env, stdio: 'inherit' });
    delete env.BUZZ_PRIVATE_KEY;
    const result = Promise.withResolvers<number>();
    child.once('error', () => result.reject(new Error('Could not start the pinned Buzz CLI.')));
    child.once('exit', code => result.resolve(code ?? 1));
    return await result.promise;
  } finally { key.secret.fill(0); }
}

try { process.exitCode = await run(); }
catch (error) {
  console.error(`omp-buzz-cli: ${error instanceof Error && !('code' in error) ? error.message : 'No usable Buzz lease or key. Run /buzz status.'}`);
  process.exitCode = 1;
}
