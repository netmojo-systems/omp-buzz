import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { constants, closeSync, mkdirSync, openSync, fstatSync, lstatSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync, appendFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { getPublicKey } from 'nostr-tools/pure';
import { hexKey } from './relay.ts';

export interface Binding { name: string; relay: string; agent: string; owner: string; label?: string }
export const state = join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'omp-buzz');
export const keyDir = join(homedir(), '.config', 'buzz-agents');
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim();
}
export function projectRoot(cwd: string) {
  let root: string;
  try { root = git(cwd, 'rev-parse', '--show-toplevel'); }
  catch { root = cwd; }
  return realpathSync(root);
}
export function relayUrl(value: string) {
  const url = new URL(value.trim());
  if (url.protocol === 'https:') url.protocol = 'wss:';
  if (url.protocol !== 'wss:' || url.username || url.password || url.search || url.hash) throw new Error('Use an HTTPS or WSS relay URL without credentials, query, or fragment.');
  return url;
}
export function keyPath(name: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name)) throw new Error('Invalid Buzz identity name.');
  return join(keyDir, `${name}.key`);
}
export function readKey(name: string) {
  const fd = openSync(keyPath(name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600 || stat.size > 4096) throw new Error('Buzz key must be your regular mode-0600 file.');
    const raw = readFileSync(fd, 'utf8').match(/^Secret key:[ \t]*([a-fA-F0-9]{64})[ \t]*\r?$/m)?.[1];
    if (!raw) throw new Error('Invalid Buzz key file.');
    const secret = Buffer.from(raw, 'hex');
    try { return { secret, agent: getPublicKey(secret) }; }
    catch { secret.fill(0); throw new Error('Invalid Buzz private key.'); }
  } finally { closeSync(fd); }
}
export function saveKey(name: string, secret: Uint8Array, agent: string) {
  mkdirSync(keyDir, { mode: 0o700, recursive: true });
  writeFileSync(keyPath(name), `Secret key: ${Buffer.from(secret).toString('hex')}\nPublic key: ${agent}\n`, { flag: 'wx', mode: 0o600 });
}

export function parseBinding(raw: string): Binding {
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== 'object' || !('name' in value) || typeof value.name !== 'string' ||
    !('relay' in value) || typeof value.relay !== 'string' || !('agent' in value) || typeof value.agent !== 'string' ||
    !('owner' in value) || typeof value.owner !== 'string' || !hexKey.test(value.agent) || !hexKey.test(value.owner) || value.agent === value.owner) throw new Error('Invalid Buzz project binding.');
  keyPath(value.name);
  const label = 'label' in value ? value.label : undefined;
  if (label !== undefined && (typeof label !== 'string' || !label.trim())) throw new Error('Invalid Buzz display name.');
  return { name: value.name, relay: relayUrl(value.relay).href, agent: value.agent, owner: value.owner, label };
}
const bindingFile = (root: string) => join(root, '.omp', 'buzz.json');
export function loadBinding(root: string) {
  const path = bindingFile(root);
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT' && !lstatSync(path, { throwIfNoEntry: false })) return;
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile()) throw new Error('Buzz project binding is not a regular file.');
    return parseBinding(readFileSync(fd, 'utf8'));
  } finally { closeSync(fd); }
}
export function saveBinding(root: string, value: Binding) {
  let gitRoot: string | undefined;
  try { gitRoot = git(root, 'rev-parse', '--show-toplevel'); } catch { /* Non-Git directory. */ }
  if (gitRoot) {
    const exclude = resolve(root, git(root, 'rev-parse', '--git-path', 'info/exclude'));
    mkdirSync(dirname(exclude), { recursive: true });
    const rule = '/.omp/buzz.json';
    try {
      if (!readFileSync(exclude, 'utf8').split(/\r?\n/).includes(rule)) appendFileSync(exclude, `\n${rule}\n`);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      writeFileSync(exclude, `${rule}\n`, { flag: 'wx' });
    }
    try { git(root, 'check-ignore', '--', '.omp/buzz.json'); }
    catch { throw new Error('Git does not ignore .omp/buzz.json; no binding was written.'); }
  }
  const path = bindingFile(root);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
}

/** Change only the label of the identity that is currently connected. */
export function saveLabel(root: string, expected: Binding, label: string): void {
  const current = loadBinding(root);
  if (!current || current.name !== expected.name || current.agent !== expected.agent ||
      current.relay !== expected.relay || current.owner !== expected.owner) {
    throw new Error('Buzz binding changed while connected.');
  }
  const path = bindingFile(root);
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify({ ...current, label }, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } finally { unlink(temporary); }
}
const approvalFile = (root: string, b: Binding) => join(state, 'approvals', digest(JSON.stringify([root, b.relay, b.agent, b.owner])));
export function approved(root: string, b: Binding) {
  try { return readFileSync(approvalFile(root, b), 'utf8') === 'approved\n'; }
  catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false; throw error; }
}
export function approve(root: string, b: Binding) {
  const path = approvalFile(root, b);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, 'approved\n', { mode: 0o600 });
}

function acquire(path: string, create: boolean, exclusive = false) {
  const db = new Database(path, { create });
  try {
    if (exclusive) db.exec('CREATE TABLE IF NOT EXISTS generation (id INTEGER)');
    db.exec(exclusive ? 'BEGIN EXCLUSIVE' : 'BEGIN IMMEDIATE');
    return db;
  }
  catch (error) { db.close(); throw error; }
}
const busy = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'SQLITE_BUSY';

/** A second local listener cannot take an identity already in use. */
export class BuzzIdentityInUseError extends Error {
  constructor() { super('Another local omp session owns this Buzz identity.'); }
}

export function claim(b: Binding) {
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const path = join(state, `${digest(`${b.relay}\0${b.agent}`)}.sqlite`);
  try { return acquire(path, true); }
  catch (error) { if (busy(error)) throw new BuzzIdentityInUseError(); throw error; }
}
const leaseRecord = (id: string) => join(state, 'leases', `${digest(id)}.json`);
const unlink = (path: string) => { try { unlinkSync(path); } catch (e) { if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) throw e; } };

/** A process-held generation lock prevents a later owner from validating an old record. */
export function publishLease(id: string, binding: Binding, cli: string) {
  const record = leaseRecord(id), dir = dirname(record), generation = randomUUID();
  const path = join(dir, `${generation}.sqlite`), temp = join(dir, `${generation}.json`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // A second process with the same conversation ID cannot replace its route.
  const conversation = acquire(`${record}.sqlite`, true);
  let lock: Database;
  try { lock = acquire(path, true, true); }
  catch (error) { conversation.close(); throw error; }
  try {
    const contents = JSON.stringify({ binding, cli, generation });
    writeFileSync(temp, contents, { flag: 'wx', mode: 0o600 });
    renameSync(temp, record);
    return () => {
      lock.close();
      try { if (readFileSync(record, 'utf8') === contents) unlink(record); }
      catch (e) { if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) throw e; }
      finally {
        try { unlink(path); }
        finally { conversation.close(); }
      }
    };
  } catch (error) {
    lock.close();
    conversation.close();
    unlink(temp);
    unlink(path);
    throw error;
  }
}
export function liveLease(id: string) {
  const record = leaseRecord(id);
  const contents = readFileSync(record, 'utf8');
  const value: unknown = JSON.parse(contents);
  if (!value || typeof value !== 'object' || !('generation' in value) || typeof value.generation !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(value.generation) || !('cli' in value) || typeof value.cli !== 'string' || !value.cli.startsWith('/') || !('binding' in value)) throw new Error('Invalid Buzz lease.');
  const path = join(dirname(record), `${value.generation}.sqlite`);
  const probe = new Database(path, { readonly: true, create: false });
  try { probe.query('SELECT count(*) FROM sqlite_master').get(); }
  catch (error) {
    if (!busy(error)) throw error;
    if (readFileSync(record, 'utf8') !== contents) throw new Error('Buzz lease changed.');
    return { binding: parseBinding(JSON.stringify(value.binding)), cli: value.cli, generation: value.generation };
  }
  finally { probe.close(); }
  throw new Error('Buzz lease is no longer live.');
}
