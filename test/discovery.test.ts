import { test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Storage paths are set at module import, so start a fresh process with an isolated home.
function inHome(script: string) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'omp-buzz-discovery-')));
  try {
    const child = Bun.spawnSync([process.execPath, '--no-env-file', '-e', `
      import assert from 'node:assert/strict';
      import {mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
      import {join} from 'node:path';
      import {approve, keyDir, keyPath, loadBinding, readKey, saveBinding, saveKey, saveLabel, state} from ${JSON.stringify(new URL('../src/binding.ts', import.meta.url).href)};
      import {folderChoice, freshName, identityChoices, rememberProject} from ${JSON.stringify(new URL('../src/discovery.ts', import.meta.url).href)};
      const home = process.env.HOME;
      ${script}
    `], { cwd: home, env: { ...process.env, HOME: home, XDG_STATE_HOME: home } });
    if (child.exitCode !== 0) throw new Error(child.stderr.toString() || 'Discovery fixture failed.');
  } finally { rmSync(home, { recursive: true, force: true }); }
}

test('discovery returns only current approved metadata plus valid standalone keys, including legacy secret-only files', () => {
  inHome(`
    mkdirSync(keyDir, { recursive: true });
    function key(name, digit) {
      writeFileSync(keyPath(name), 'Secret key: ' + digit.repeat(64) + '\\n', { mode: 0o600 });
      const { secret, agent } = readKey(name);
      secret.fill(0);
      return agent;
    }
    const first = key('first', '1'), second = key('second', '2'), lone = key('lone', '3');
    writeFileSync(keyPath('broken'), 'unusable', { mode: 0o600 });
    function project(dir, name, agent, allow) {
      const root = join(home, dir), binding = { name, agent, label: 'Shared', owner: 'a'.repeat(64), relay: 'wss://example.org/' };
      mkdirSync(root);
      saveBinding(root, binding);
      if (allow) approve(root, binding);
      rememberProject(root);
      return root;
    }
    const a = project('a', 'first', first, true), b = project('b', 'second', second, true);
    const old = project('old', 'first', first, false);
    approve(old, loadBinding(old)); // Not indexed by the earlier unapproved call.
    rememberProject(a); // Repeated connects do not duplicate a candidate.
    assert.deepEqual(identityChoices(), [
      { name: 'lone', agent: lone },
      { name: 'first', agent: first, label: 'Shared', root: a },
      { name: 'second', agent: second, label: 'Shared', root: b },
    ]);
    const moved = join(home, 'moved');
    renameSync(old, moved);
    assert.deepEqual(folderChoice('~/moved'), { name: 'first', agent: first, label: 'Shared', root: moved });
    assert.equal(folderChoice(old), undefined);

    saveLabel(a, loadBinding(a), 'Renamed');
    assert.equal(identityChoices().find(choice => choice.root === a)?.label, 'Renamed');
    const replaced = key('first', '4');
    assert.deepEqual(identityChoices().find(choice => choice.name === 'first'), { name: 'first', agent: replaced });
    rmSync(b, { recursive: true });
    assert.deepEqual(identityChoices().find(choice => choice.name === 'second'), { name: 'second', agent: second });

    rmSync(state, { recursive: true });
    writeFileSync(state, 'not a directory');
    rememberProject(moved); // Index failure is nonfatal.
    assert.equal(folderChoice(moved)?.root, moved);
    assert.equal(identityChoices().length, 3);
  `);
});

test('fresh names are valid and avoid every occupied path; exclusive saves reject a later collision', () => {
  inHome(`
    assert.equal(freshName('Work/Example'), 'work-example');
    const seed = 'A'.repeat(100), first = freshName(seed);
    assert.equal(first, 'a'.repeat(64));
    const secret = Buffer.alloc(32, 1);
    saveKey(first, secret, 'f'.repeat(64));
    const second = freshName(seed);
    assert.equal(second, 'a'.repeat(62) + '-2');
    symlinkSync(join(home, 'missing'), keyPath(second));
    const third = freshName(seed);
    assert.equal(third, 'a'.repeat(62) + '-3');
    saveKey(third, secret, 'f'.repeat(64));
    assert.throws(() => saveKey(third, Buffer.alloc(32, 2), 'b'.repeat(64)), { code: 'EEXIST' });
    assert.equal(readKey(third).agent, readKey(first).agent);
  `);
});

test('a dangling project binding is broken, not unbound', () => {
  inHome(`
    assert.equal(loadBinding(home), undefined);
    mkdirSync(join(home, '.omp'));
    symlinkSync(join(home, 'missing'), join(home, '.omp', 'buzz.json'));
    assert.throws(() => loadBinding(home), { code: 'ENOENT' });
  `);
});
