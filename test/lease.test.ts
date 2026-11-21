import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const moduleUrl = new URL('../src/binding.ts', import.meta.url).href;
const wrapper = new URL('../src/omp-buzz-cli.ts', import.meta.url).pathname;

test('a crashed lease owner cannot authorize a wrapper call in a resumed conversation', async () => {
  const state = mkdtempSync(join(tmpdir(), 'omp-buzz-lease-test-'));
  const keys = join(state, '.config', 'buzz-agents');
  mkdirSync(keys, { recursive: true });
  const secret = '01'.repeat(32);
  const key = join(keys, 'test.key');
  writeFileSync(key, `Secret key: ${secret}\n`, { mode: 0o600 });
  const binary = join(state, 'buzz-fixture');
  writeFileSync(binary, `#!/bin/sh\n[ "$BUZZ_PRIVATE_KEY" = '${secret}' ] && [ "$BUZZ_RELAY_URL" = 'https://example.org/' ] && [ -z "$BUZZ_AUTH_TAG" ] && [ "$2" = 'list' ] && echo bound\n`, { mode: 0o700 });
  const env = { ...process.env, HOME: state, XDG_STATE_HOME: state, PI_SESSION_ID: 'conversation', BUZZ_PRIVATE_KEY: 'wrong', BUZZ_AUTH_TAG: 'wrong' };
  const owner = Bun.spawn([process.execPath, '--no-env-file', '-e', `
    import {publishLease,readKey} from ${JSON.stringify(moduleUrl)};
    const release = publishLease('conversation', {name:'test', relay:'wss://example.org/', agent:readKey('test').agent, owner:'b'.repeat(64)}, ${JSON.stringify(binary)});
    process.on('exit', release);
    console.log('ready');
    setInterval(() => {}, 1000);
  `], { env, stdout: 'pipe' });
  try {
    const reader = owner.stdout.getReader();
    const { value } = await reader.read();
    reader.releaseLock();
    expect(new TextDecoder().decode(value)).toBe('ready\n');
    const check = `import {liveLease} from ${JSON.stringify(moduleUrl)}; console.log(liveLease('conversation').binding.name);`;
    const live = Bun.spawnSync([process.execPath, '--no-env-file', '-e', check], { env });
    expect(live.stdout.toString().trim()).toBe('test');
    const run = (...args: string[]) => Bun.spawnSync([process.execPath, '--no-env-file', wrapper, ...args], { env, cwd: state });
    expect(run('channels', 'list').stdout.toString()).toBe('bound\n');
    expect(run('channels', 'list', '--relay=https://other.example.org').exitCode).toBe(1);
    writeFileSync(key, `Secret key: ${'02'.repeat(32)}\n`);
    expect(run('channels', 'list').stderr.toString()).toContain('does not match the live binding');
    owner.kill('SIGKILL');
    await owner.exited;
    const stopped = Bun.spawnSync([process.execPath, '--no-env-file', wrapper, 'channels', 'list'], { env });
    expect(stopped.exitCode).toBe(1);
    expect(stopped.stderr.toString()).toContain('lease is no longer live');
  } finally {
    owner.kill();
    await owner.exited;
    rmSync(state, { recursive: true, force: true });
  }
});
