import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { decodeSource, readSamples, sourceName, validateSample } from '../src/locator-source.ts';

async function temp(t: TestContext) {
  const root = await realpath(tmpdir());
  const dir = await mkdtemp(path.join(root, 'orca-authorized-samples-'));
  t.after(async () => {
    assert.equal(path.dirname(dir), root);
    assert.ok(path.basename(dir).startsWith('orca-authorized-samples-'));
    await rm(dir, { recursive: true, force: true, maxRetries: 2 });
  });
  return dir;
}

test('A18 UTF-8 BOM, CRLF, GB18030 and exact byte identity survive decoding', () => {
  const pairs: [Buffer, string][] = [
    [Buffer.from('\ufeff文本\r\n下一行'), '文本\r\n下一行'],
    [Buffer.from('const x=1;'), 'const x=1;'],
    [Buffer.from('d6d0cec4', 'hex'), '中文'],
    [Buffer.from('9439fc36', 'hex'), '😀'],
    [Buffer.from([0xff,0xfe,0x41,0x00]), 'A'],
    [Buffer.from('\ufeff页面🩺','utf16le'), '页面🩺'],
    [Buffer.from('\ufeff页面🩺','utf16le').swap16(), '页面🩺'],
  ];
  for (const [bytes, expected] of pairs) {
    const result = decodeSource('例子.csp', bytes);
    assert.equal(result.text, expected);
    assert.equal(result.sha256, createHash('sha256').update(bytes).digest('hex'));
    assert.equal(result.bytes, bytes.length);
    assert.deepEqual(validateSample(result), result);
  }
});

test('A19 unknown encodings and truncation are visible and cannot be mistaken for a full text', () => {
  for (const bytes of [Buffer.from([0xff]), Buffer.from('\0abc'), Buffer.from('efbbbf80', 'hex'),
    Buffer.from([0xff,0xfe,0x41]), Buffer.from([0xfe,0xff,0xd8,0]), Buffer.from('\ufffd')]) {
    const item = decodeSource('x.js', bytes);
    assert.equal(item.unknownEncoding, true);
    assert.equal(item.text, '');
    assert.deepEqual(validateSample(item), item);
    assert.throws(() => validateSample({ ...item, text: 'injected' }));
  }
  const long = decodeSource('x.css', Buffer.from('a'.repeat(1024 * 1024 - 1) + '😀end'));
  assert.equal(long.truncated, true);
  assert.equal(long.text.length, 1024 * 1024 - 1);
  assert.deepEqual(validateSample(long), long);
  assert.throws(() => validateSample({ ...long, truncated: false }));
});

test('A19 exact file names reject paths, wildcards, unsupported resources and directory-prefixed wire classes', () => {
  for (const f of ['a/../bad.js','C:/test.js','*.js','a?b.js','/root.csp','a\\b.js','a.js:stream',
    'a/CON.js','nul.cls','remote/PRN.cls','node_modules/s.js','A#1.js','A%2Ejs','..hidden.js','x.mac','report.raq','x.inc']) {
    assert.throws(() => sourceName(f, 'request'));
  }
  assert.equal(sourceName('报表/统计.raq', 'resource'), '报表/统计.raq');
  assert.equal(sourceName('web/web.C.cls', 'sample'), 'web/web.C.cls');
  assert.throws(() => sourceName('web/web.C.cls', 'request'));
  assert.equal(sourceName('web.C.cls', 'request'), 'web.C.cls');
});

test('A18 only picker-selected files are read. Relative folders, duplicate basenames and original bytes are preserved', async t => {
  const root = await temp(t);
  const a = path.join(root, 'a', 'main.js');
  const b = path.join(root, 'b', 'main.js');
  const untouched = path.join(root, 'not-approved.js');
  for (const file of [a, b]) await mkdir(path.dirname(file));
  await writeFile(a, 'throw new Error("file content is data");');
  await writeFile(b, '另一个入口');
  await writeFile(untouched, 'do not index');
  const before = await readFile(a);
  const found = await readSamples([a, b, a]);
  assert.deepEqual(found.map(f => f.file), ['a/main.js', 'b/main.js']);
  assert.equal(found[1].text, '另一个入口');
  assert.deepEqual(await readFile(a), before);
  assert.deepEqual((await readdir(root)).sort(), ['a','b','not-approved.js']);
  assert.deepEqual(await readSamples([]), []);
});

test('A19 reject unsafe remote/implicit cloud paths, excessive count/size and invalid source files', async t => {
  const root = await temp(t);
  for (const name of ['../bad.js', '\\\\server\\share\\x.js', 'file:///tmp/x.js',
    path.join(root, 'OneDrive', 'x.js'), path.join(root, 'Dropbox', 'x.js'),
    path.join(root, '.git', 'config.js'), path.join(root, '只读.lnk'), path.join(root, 'README.md')]) {
    await assert.rejects(readSamples([name]));
  }
  await assert.rejects(readSamples(Array.from({ length: 41 }, () => path.join(root, 'main.js'))), /40/);
  const file = path.join(root, 'too-big.js');
  await writeFile(file, Buffer.alloc(16 * 1024 * 1024 + 1));
  await assert.rejects(readSamples([file]), /16 MiB/);
  await writeFile(file, '');
  await assert.rejects(readSamples([file]), /不能为空/);
});

test('A19 hardlinks and junctions to a different directory are refused', async t => {
  const root = await temp(t);
  const secret = path.join(root, 'private');
  const target = path.join(secret, 'private.js');
  const alias = path.join(root, 'alias');
  const linked = path.join(root, 'linked.js');
  await mkdir(secret);
  await writeFile(target, 'not selected');
  await symlink(secret, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(readSamples([path.join(alias, 'private.js')]), /重定向|磁盘|链接/);
  await link(target, linked);
  await assert.rejects(readSamples([linked]), /链接/);
});
