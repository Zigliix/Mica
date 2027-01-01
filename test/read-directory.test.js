import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readDirectory } from '../src/tools/read-directory.js';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mica-directory-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return {
    root,
    allowedPart: name => !name.startsWith('.') && name !== 'node_modules',
    resolve(input, options) {
      assert.equal(options.allowRoot, true);
      if (!['.', 'src/lib'].includes(input)) throw new Error('Chemin interdit.');
      return path.join(root, input);
    },
  };
}

test('read_directory indique le dossier courant et le chemin relatif sans changer de dossier', async t => {
  const context = await fixture(t);
  const cwd = process.cwd();
  const nested = path.join(context.root, 'src', 'lib');
  await fs.mkdir(nested, { recursive: true });
  await fs.writeFile(path.join(context.root, 'README.md'), 'Mica');
  assert.deepEqual(await readDirectory({}, context), {
    cwd: context.root, path: '.', truncated: false, nextOffset: null,
    entries: [{ name: 'README.md', type: 'file' }, { name: 'src', type: 'directory' }],
  });
  assert.deepEqual(await readDirectory({ path: 'src/lib' }, context), {
    cwd: nested, path: 'src/lib', entries: [], truncated: false, nextOffset: null,
  });
  assert.equal(process.cwd(), cwd);
  await assert.rejects(readDirectory({ path: '..' }, context), /Chemin interdit/);
});

test('read_directory filtre avant pagination, trie et ignore les liens physiques multiples', async t => {
  const context = await fixture(t);
  const names = Array.from({ length: 101 }, (_, index) => String(index).padStart(3, '0'));
  await Promise.all([...names].reverse().map(name => fs.writeFile(path.join(context.root, name), '')));
  const hidden = path.join(context.root, '.env');
  await fs.writeFile(hidden, 'privé');
  await fs.link(hidden, path.join(context.root, '000-link'));
  await fs.mkdir(path.join(context.root, 'node_modules'));
  const page = await readDirectory({}, context);
  assert.equal(page.truncated, true);
  assert.equal(page.nextOffset, 100);
  assert.deepEqual(page.entries.map(item => item.name), names.slice(0, 100));
  const last = await readDirectory({ offset: page.nextOffset }, context);
  assert.deepEqual(last.entries, [{ name: '100', type: 'file' }]);
  assert.equal(last.truncated, false);
  assert.equal(last.nextOffset, null);
  assert.equal((await readDirectory({ offset: 1 }, context)).truncated, false);
  assert.deepEqual((await readDirectory({ offset: 101 }, context)).entries, []);
});

test('read_directory refuse les offsets invalides et respecte l’annulation', async () => {
  for (const offset of [-1, 0.1, '1', null, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(readDirectory({ offset }, {}), /offset/);
  }
  await assert.rejects(readDirectory({}, { signal: AbortSignal.abort() }), { name: 'AbortError' });
});
