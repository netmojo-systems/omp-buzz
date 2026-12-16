import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import * as storage from '../src/binding.ts';
import * as discovery from '../src/discovery.ts';
import { prepareBinding } from '../src/setup.ts';

const root = '/projects/destination';
const suggested = `${hostname().split('.')[0]}/destination`;
const relay = 'wss://relay.test.invalid/';
const owner = 'a'.repeat(64);
const source = { name: 'hive', agent: 'b'.repeat(64), label: 'Worker Bee', root: '/projects/source' };
const binding = { name: source.name, agent: source.agent, label: source.label, relay, owner };

const savedEnvOwner = process.env.OMP_BUZZ_OWNER;
afterEach(() => {
  mock.restore();
  if (savedEnvOwner === undefined) delete process.env.OMP_BUZZ_OWNER;
  else process.env.OMP_BUZZ_OWNER = savedEnvOwner;
});

/** No filesystem discovery, key access, cache writes, or enrollment requests escape this fixture. */
function setup(inputs: readonly (string | undefined)[] = [], selections: readonly (number | 'search' | undefined)[] = [], confirms: readonly boolean[] = []) {
  let inputIndex = 0, selectionIndex = 0, confirmIndex = 0;
  const load = spyOn(storage, 'loadBinding').mockReturnValue(undefined);
  const approved = spyOn(storage, 'approved').mockReturnValue(false);
  const approve = spyOn(storage, 'approve').mockImplementation(() => {});
  const saveBinding = spyOn(storage, 'saveBinding').mockImplementation(() => {});
  const saveKey = spyOn(storage, 'saveKey').mockImplementation(() => {});
  const readKey = spyOn(storage, 'readKey').mockImplementation(() => ({ agent: source.agent, secret: Buffer.alloc(32, 1) }));
  // Only explicit names probe for existence. Point that probe at a known test file or its nonexistent child.
  const file = fileURLToPath(import.meta.url);
  spyOn(storage, 'keyPath').mockImplementation(name => name === source.name ? file : `${file}/${name}`);
  const choices = spyOn(discovery, 'identityChoices').mockReturnValue([source]);
  const folder = spyOn(discovery, 'folderChoice').mockReturnValue(undefined);
  const fresh = spyOn(discovery, 'freshName').mockReturnValue('destination-2');
  const remember = spyOn(discovery, 'rememberProject').mockImplementation(() => {});
  const ui = {
    input: mock(async (title: string, _placeholder?: string) => {
      if (inputIndex >= inputs.length) throw new Error(`Unexpected input: ${title}`);
      return inputs[inputIndex++];
    }),
    select: mock(async (title: string, rows: string[]) => {
      if (selectionIndex >= selections.length) throw new Error(`Unexpected selector: ${title}`);
      const selection = selections[selectionIndex++];
      return selection === 'search' ? rows[0] : selection === undefined ? undefined : rows[selection + 1];
    }),
    confirm: mock(async (title: string, _message: string) => {
      if (confirmIndex >= confirms.length) throw new Error(`Unexpected confirmation: ${title}`);
      return confirms[confirmIndex++];
    }),
    notify: mock(() => {}), editor: mock(async () => undefined),
  };
  const ctx = { ui } as unknown as ExtensionContext;
  const noWrites = () => {
    for (const write of [saveKey, saveBinding, approve, remember]) expect(write).not.toHaveBeenCalled();
  };
  return { ctx, ui, load, approved, approve, saveBinding, saveKey, readKey, choices, folder, fresh, remember, noWrites };
}

test('a valid approved binding bypasses setup', async () => {
  const s = setup();
  s.load.mockReturnValue(binding);
  s.approved.mockReturnValue(true);
  expect(await prepareBinding(s.ctx, root, '', relay)).toEqual(binding);
  expect(s.readKey).toHaveBeenCalledWith(source.name);
  expect(s.choices).not.toHaveBeenCalled();
  s.noWrites();
});

test.each(['unreadable', 'missing', 'mismatch'])('a broken binding (%s) cannot start creation', async problem => {
  const s = setup();
  s.load.mockReturnValue(binding);
  if (problem === 'unreadable') s.load.mockImplementation(() => { throw new Error('Unreadable binding'); });
  if (problem === 'missing') s.readKey.mockImplementation(() => { throw new Error('Missing key'); });
  if (problem === 'mismatch') s.load.mockReturnValue({ ...binding, agent: 'c'.repeat(64) });
  await expect(prepareBinding(s.ctx, root, '', relay)).rejects.toThrow(/Unreadable binding|Missing key|does not match/);
  expect(s.ui.input).not.toHaveBeenCalled();
  expect(s.fresh).not.toHaveBeenCalled();
  s.noWrites();
});

test.each(['', 'Y'])('create answer %j uses a fresh name and keeps the suggested display label', async answer => {
  const s = setup([owner, answer, ''], [], [true]);
  const result = await prepareBinding(s.ctx, root, '', relay);
  expect(result).toMatchObject({ name: 'destination-2', label: suggested, relay, owner });
  expect(s.fresh).toHaveBeenCalledWith(suggested);
  expect(s.readKey).not.toHaveBeenCalled();
  expect(s.saveKey.mock.calls[0][0]).toBe(result!.name);
  expect(s.saveBinding).toHaveBeenCalledWith(root, result);
  expect(s.approve).toHaveBeenCalledWith(root, result);
  expect(s.remember).toHaveBeenCalledWith(root);
  expect(s.ui.editor).not.toHaveBeenCalled();
});

test('a collision during key creation cannot switch to an existing key', async () => {
  const s = setup([owner, '', ''], [], [true]);
  s.saveKey.mockImplementation(() => { throw new Error('EEXIST'); });
  await expect(prepareBinding(s.ctx, root, '', relay)).rejects.toThrow('EEXIST');
  expect(s.readKey).not.toHaveBeenCalled();
  expect(s.saveBinding).not.toHaveBeenCalled();
  expect(s.approve).not.toHaveBeenCalled();
  expect(s.remember).not.toHaveBeenCalled();
});

test.each([source.label.toLowerCase(), source.name, source.agent.toUpperCase()])('reuse finds %s and verifies its key', async query => {
  const s = setup([owner, 'n', query, ''], ['search'], [true]);
  expect(await prepareBinding(s.ctx, root, '', relay)).toEqual(binding);
  expect(s.readKey).toHaveBeenCalledWith(source.name);
  expect(s.saveKey).not.toHaveBeenCalled();
  expect(s.approved).not.toHaveBeenCalled();
  expect(s.approve).toHaveBeenCalledWith(root, binding);
  expect(s.fresh).not.toHaveBeenCalled();
});

test('reuse retries an empty search result and accepts an unindexed project folder', async () => {
  const s = setup([owner, 'n', 'missing', source.root, 'Edited label'], [], [true, true]);
  s.choices.mockReturnValue([]);
  s.folder.mockImplementation(input => input === source.root ? source : undefined);
  expect(await prepareBinding(s.ctx, root, '', relay)).toEqual({ ...binding, label: 'Edited label' });
  expect(s.ui.confirm.mock.calls.map(call => call[0])).toEqual(['No matching Buzz identity', 'Approve Buzz binding?']);
  expect(s.saveKey).not.toHaveBeenCalled();
});

test('duplicate labels show each folder and public key before selecting a local key', async () => {
  const other = { ...source, name: 'other', agent: 'c'.repeat(64), root: '/projects/other' };
  const s = setup([owner, 'n', source.label, ''], ['search', 1], [true]);
  s.choices.mockReturnValue([other, source]);
  expect(await prepareBinding(s.ctx, root, '', relay)).toEqual(binding);
  const rows = s.ui.select.mock.calls[1][1].slice(1);
  for (const [i, choice] of [other, source].entries()) {
    expect(rows[i].startsWith(choice.label)).toBe(true);
    expect(rows[i]).toContain(choice.root);
    expect(rows[i]).toContain(choice.agent.slice(0, 8));
  }
  expect(s.readKey).toHaveBeenCalledWith(source.name);
});

test('a folder with a mismatched local key cannot bind even if its project metadata looks valid', async () => {
  const s = setup([owner, 'n', source.root, '']);
  s.choices.mockReturnValue([]);
  s.folder.mockReturnValue({ ...source, agent: 'c'.repeat(64) });
  await expect(prepareBinding(s.ctx, root, '', relay)).rejects.toThrow('does not match the selected identity');
  expect(s.ui.confirm).not.toHaveBeenCalled();
  s.noWrites();
});

test.each([
  { where: 'create question', inputs: [owner, undefined], rows: [], confirms: [] },
  { where: 'reuse picker', inputs: [owner, 'n'], rows: [undefined], confirms: [] },
  { where: 'empty search results', inputs: [owner, 'n', 'not found'], rows: ['search' as const], confirms: [false] },
  { where: 'new key approval', inputs: [owner, '', ''], rows: [], confirms: [false] },
  { where: 'existing key approval', inputs: [owner, 'n', ''], rows: [0], confirms: [false] },
])('cancelling at $where writes nothing', async ({ inputs, rows, confirms }) => {
  const s = setup(inputs, rows, confirms);
  expect(await prepareBinding(s.ctx, root, '', relay)).toBeUndefined();
  s.noWrites();
});

test.each([source.name, 'new-explicit-name'])('explicit name %s bypasses discovery and remains unchanged', async name => {
  const s = setup([owner, 'My agent'], [], [true]);
  expect(await prepareBinding(s.ctx, root, name, relay)).toMatchObject({ name, label: 'My agent' });
  expect(s.choices).not.toHaveBeenCalled();
  expect(s.fresh).not.toHaveBeenCalled();
  expect(s.readKey).toHaveBeenCalledTimes(name === source.name ? 1 : 0);
  expect(s.saveKey).toHaveBeenCalledTimes(name === source.name ? 0 : 1);
});

test('without an invite, reuse shows enrollment for the selected agent and does not return a binding to connect', async () => {
  const s = setup([relay, owner, 'n', ''], [0], [true]);
  expect(await prepareBinding(s.ctx, root, '')).toBeUndefined();
  expect(s.saveBinding).toHaveBeenCalledWith(root, binding);
  expect(s.remember).toHaveBeenCalledWith(root);
  expect(s.ui.editor).toHaveBeenCalledWith(expect.any(String), expect.stringContaining(source.agent));
});

test('OMP_BUZZ_OWNER pre-fills the owner prompt and Enter accepts it', async () => {
  process.env.OMP_BUZZ_OWNER = `  ${owner.toUpperCase()}  `;
  const s = setup(['', '', ''], [], [true]);
  expect(await prepareBinding(s.ctx, root, '', relay)).toMatchObject({ owner, relay });
  expect(s.ui.input).toHaveBeenNthCalledWith(1, 'Buzz owner public key (hex)', owner);
});

test('typing a different owner key overrides OMP_BUZZ_OWNER', async () => {
  const other = 'd'.repeat(64);
  process.env.OMP_BUZZ_OWNER = owner;
  const s = setup([other, '', ''], [], [true]);
  expect(await prepareBinding(s.ctx, root, '', relay)).toMatchObject({ owner: other, relay });
  expect(s.ui.input).toHaveBeenNthCalledWith(1, 'Buzz owner public key (hex)', owner);
});

test('an invalid OMP_BUZZ_OWNER is ignored', async () => {
  process.env.OMP_BUZZ_OWNER = 'not-a-hex-key';
  const s = setup([''], [], []);
  await expect(prepareBinding(s.ctx, root, '', relay)).rejects.toThrow('64-character hex owner public key');
  expect(s.ui.input).toHaveBeenNthCalledWith(1, 'Buzz owner public key (hex)', undefined);
});
