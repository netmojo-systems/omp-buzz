import { Database } from 'bun:sqlite';
import { lstatSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { approved, keyDir, keyPath, loadBinding, projectRoot, readKey, state, type Binding } from './binding.ts';

export interface IdentityChoice { name: string; agent: string; label?: string; root?: string }

const indexPath = join(state, 'projects.sqlite');

/** Index only locations: labels can change and approval cannot be inferred from a cache entry. */
export function rememberProject(root: string): void {
  try {
    const binding = loadBinding(root);
    if (!isAbsolute(root) || !binding || !approved(root, binding)) return;
    mkdirSync(state, { recursive: true, mode: 0o700 });
    const db = new Database(indexPath, { create: true });
    try {
      db.exec('PRAGMA busy_timeout = 1000; CREATE TABLE IF NOT EXISTS projects (root TEXT PRIMARY KEY)');
      db.query('INSERT OR IGNORE INTO projects (root) VALUES (?)').run(root);
    } finally { db.close(); }
  } catch { /* A missing or unwritable cache must not prevent a connection. */ }
}

function indexedRoots(): string[] {
  try {
    const db = new Database(indexPath, { readonly: true, create: false });
    try { return db.query<{ root: string }, []>('SELECT root FROM projects').all().map(row => row.root); }
    finally { db.close(); }
  } catch { return []; }
}

function projectChoice(root: string, { name, agent, label }: Binding): IdentityChoice {
  return { name, agent, label, root };
}

/** Called on explicit reuse only, not when connecting a bound project. */
export function identityChoices(): IdentityChoice[] {
  const projects = new Map<string, IdentityChoice[]>();
  for (const root of indexedRoots()) {
    try {
      if (typeof root !== 'string' || !isAbsolute(root)) continue;
      const binding = loadBinding(root);
      if (!binding || !approved(root, binding)) continue;
      const choice = projectChoice(root, binding);
      const existing = projects.get(binding.name);
      if (existing) existing.push(choice);
      else projects.set(binding.name, [choice]);
    } catch { /* Ignore moved, unreadable or invalid source projects. */ }
  }

  const choices: IdentityChoice[] = [];
  let files;
  try { files = readdirSync(keyDir, { withFileTypes: true }); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return choices;
    throw error;
  }
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith('.key')) continue;
    const name = file.name.slice(0, -4);
    try {
      const { secret, agent } = readKey(name);
      secret.fill(0);
      const matches = projects.get(name)?.filter(choice => choice.agent === agent);
      if (matches?.length) choices.push(...matches);
      else choices.push({ name, agent });
    } catch { /* Ignore unusable keys; keep all other identities available. */ }
  }
  return choices.sort((a, b) => (a.label ?? a.name).localeCompare(b.label ?? b.name) ||
    a.name.localeCompare(b.name) || (a.root ?? '').localeCompare(b.root ?? ''));
}

/** Explicit folder lookup also works for projects that predate the index or have moved. */
export function folderChoice(input: string): IdentityChoice | undefined {
  const value = input.trim();
  if (!value) return;
  const path = value === '~' ? homedir() : value.startsWith('~/') ? join(homedir(), value.slice(2)) : resolve(value);
  try {
    if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) return;
    const root = projectRoot(path);
    const binding = loadBinding(root);
    if (binding) return projectChoice(root, binding);
  } catch { /* Not a readable project binding. */ }
}

/** Suggest a free name; saveKey's exclusive create remains the authority if another session wins. */
export function freshName(seed: string): string {
  const base = seed.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+|-+$/g, '').slice(0, 64) || 'agent';
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? '' : `-${n}`;
    const name = base.slice(0, 64 - suffix.length) + suffix;
    if (!lstatSync(keyPath(name), { throwIfNoEntry: false })) return name;
  }
}
