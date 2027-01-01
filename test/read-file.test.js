import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readFile } from '../src/tools/read-file.js';

async function fixture(t, data) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mica-read-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'test.txt');
  await fs.writeFile(file, data);
  return (range, signal) => readFile({ path: 'test.txt', ...range }, {
    resolve: name => path.join(directory, name), checkFile: fs.lstat, maxBytes: 65536, signal,
  });
}

test('read_file conserve le contenu brut et les fins de ligne dans les plages inclusives', async t => {
  const content = 'un\r\n\r\ntrois\r\nquatre';
  const read = await fixture(t, content);
  assert.deepEqual(await read(), { content });
  assert.deepEqual(await read({ start_line: 2, end_line: 3 }), {
    content: '\r\ntrois\r\n', start_line: 2, end_line: 3, has_more: true,
  });
  assert.deepEqual(await read({ start_line: 4, end_line: 10 }), {
    content: 'quatre', start_line: 4, end_line: 4, has_more: false,
  });
  assert.equal((await read({ end_line: 1 })).content, 'un\r\n');
});

test('read_file accepte une plage dans un grand fichier et préserve les caractères UTF-8 entre blocs', async t => {
  const read = await fixture(t, 'a'.repeat(65535) + '\n🐱\n' + 'x\n'.repeat(201));
  await assert.rejects(read(), /trop volumineux/);
  assert.deepEqual(await read({ start_line: 2 }), {
    content: '🐱\n' + 'x\n'.repeat(199), start_line: 2, end_line: 201, has_more: true,
  });
  assert.deepEqual(await read({ start_line: 203 }), {
    content: 'x\n', start_line: 203, end_line: 203, has_more: false,
  });
  await assert.rejects(read({ start_line: 204 }), /fin du fichier/);
  await assert.rejects(read({ start_line: 1, end_line: 2 }), /trop volumineuse/);
});

test('read_file refuse les plages invalides, les fichiers binaires et UTF-8 invalides et respecte l’annulation', async t => {
  const read = await fixture(t, '');
  assert.deepEqual(await read(), { content: '' });
  for (const range of [{ start_line: 0 }, { start_line: 2, end_line: 1 }, { end_line: 1.5 }, { start_line: '1' }]) {
    await assert.rejects(read(range), /Plage invalide/);
  }
  await assert.rejects(read({}, AbortSignal.abort()), { name: 'AbortError' });
  for (const bytes of [Buffer.of(0), Buffer.of(0xff), Buffer.of(0xc3)]) {
    const invalid = await fixture(t, bytes);
    await assert.rejects(invalid());
    await assert.rejects(invalid({ start_line: 1 }));
  }
});
