import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { access, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixture, createNative, writeSource } from './helpers.mjs';
import { MAX_PREVIEW_TEXT_BYTES } from '../file-browser.mjs';
import { DEFAULT_REMOTE_BASE_URL } from '../remote-reader.mjs';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6s8AAAAASUVORK5CYII=', 'base64');

function encryptPayload(plain, key, aad) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  return Buffer.concat([nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

async function tryLink(target, path, type) {
  try {
    await symlink(target, path, type);
    return true;
  } catch {
    return false;
  }
}

test('panel_fs_list enforces confirmed project roots and rejects arbitrary directory or file reads', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'fs-unconfirmed-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'secret.txt'), 'outside secret');

  const { call } = await fixture(t);
  const arbitrary = await call('panel_fs_list', { root: dir });
  assert.equal(arbitrary.isError, true);
  assert.match(arbitrary.content[0].text, /不是已确认的项目根目录/);

  const arbitraryRead = await call('panel_fs_read', { root: dir, relative_path: 'secret.txt' });
  assert.equal(arbitraryRead.isError, true);
  assert.match(arbitraryRead.content[0].text, /不是已确认的项目根目录/);

  const arbitraryPath = await call('panel_fs_read', { path: join(dir, 'secret.txt') });
  assert.equal(arbitraryPath.isError, true);
  assert.match(arbitraryPath.content[0].text, /只能预览本面板已选择或本次暂存的文件/);

  const chosenFixture = await fixture(t, {
    native: createNative({ chooseDirectory: () => ({ ok: true, canceled: false, path: dir }) }),
  });
  await chosenFixture.call('panel_choose_directory');
  const afterChoose = (await chosenFixture.call('panel_fs_list', { root: dir })).structuredContent;
  assert.equal(afterChoose.entries.length, 1);
  assert.equal(afterChoose.entries[0].name, 'secret.txt');
});

test('panel_fs_list orders directories first, pages large folders and lists links as non-navigable', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'fs-tree-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const project = join(dir, 'tree-proj');
  const outside = join(dir, 'outside-target');
  await mkdir(join(project, 'sub', 'deep'), { recursive: true });
  await mkdir(join(project, 'many'), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, 'secret.js'), 'var outsideSecret = 1;');
  await writeFile(join(project, 'sub', 'deep', 'inner.js'), 'var deep = 1;\n');
  await writeFile(join(project, 'a.js'), 'var rootA = 1;\n');
  await writeFile(join(project, 'b.csp'), '<div>root B</div>\n');
  for (let index = 0; index < 205; index++) {
    await writeFile(join(project, 'many', `f${String(index).padStart(3, '0')}.js`), `var n${index} = ${index};\n`);
  }
  const linked = await tryLink(outside, join(project, 'escape-link'), 'junction');

  const { call } = await fixture(t, {
    native: createNative({ chooseDirectory: () => ({ ok: true, canceled: false, path: project }) }),
  });
  assert.equal((await call('panel_choose_directory')).structuredContent.path, project);

  const top = (await call('panel_fs_list', { root: project })).structuredContent;
  assert.equal(top.exists, true);
  assert.equal(top.relative_path, '');
  const firstNonDir = top.entries.findIndex(item => item.kind !== 'dir');
  assert.ok(firstNonDir >= 2, 'at least two directories listed before files');
  assert.ok(top.entries.slice(0, firstNonDir).every(item => item.kind === 'dir'));
  if (linked) {
    const linkEntry = top.entries.find(item => item.name === 'escape-link');
    assert.equal(linkEntry.kind, 'link');
    assert.equal(linkEntry.previewable, false);
  }

  const sub = (await call('panel_fs_list', { root: project, relative_path: 'sub/deep' })).structuredContent;
  assert.equal(sub.entries.length, 1);
  assert.equal(sub.entries[0].relative_path, 'sub/deep/inner.js');
  assert.equal(sub.entries[0].previewable, true);

  const seen = new Set();
  let offset = 0;
  for (let pageIndex = 0; pageIndex < 5; pageIndex++) {
    const page = (await call('panel_fs_list', { root: project, relative_path: 'many', offset, limit: 100 })).structuredContent;
    assert.equal(page.total, 205);
    for (const item of page.entries) seen.add(item.relative_path);
    if (page.next_offset === null) { offset = null; break; }
    offset = page.next_offset;
  }
  assert.equal(offset, null);
  assert.equal(seen.size, 205);

  if (linked) {
    const linkList = await call('panel_fs_list', { root: project, relative_path: 'escape-link' });
    assert.equal(linkList.isError, true);
    assert.match(linkList.content[0].text, /符号链接|目录联接/);
    const linkRead = await call('panel_fs_read', { root: project, relative_path: 'escape-link/secret.js' });
    assert.equal(linkRead.isError, true);
    assert.match(linkRead.content[0].text, /符号链接|目录联接|超出项目根目录/);
  }
});

test('panel_fs_list rejects traversal, absolute paths and ADS, and handles missing roots without creating them', async t => {
  const missing = join(tmpdir(), `not-created-yet-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const dir = await mkdtemp(join(tmpdir(), 'fs-traversal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const project = join(dir, 'proj');
  await mkdir(project, { recursive: true });
  await writeFile(join(project, 'ok.js'), 'var ok = 1;\n');

  const { call } = await fixture(t, {
    native: createNative({ chooseDirectory: () => ({ ok: true, canceled: false, path: project }) }),
  });
  await call('panel_choose_directory');

  for (const relativePath of ['../ok.js', '..', 'sub/../../escape', 'C:/Windows/win.ini', '/etc/passwd', 'a:C/x.js']) {
    const listed = await call('panel_fs_list', { root: project, relative_path: relativePath });
    assert.equal(listed.isError, true, relativePath);
    const read = await call('panel_fs_read', { root: project, relative_path: relativePath });
    assert.equal(read.isError, true, relativePath);
  }

  const saved = await call('panel_save_settings', { root: missing, project_name: '未建目录' });
  assert.equal(saved.isError, undefined);
  assert.equal(saved.structuredContent.root_exists, false);
  const listed = (await call('panel_fs_list', { root: missing })).structuredContent;
  assert.equal(listed.exists, false);
  assert.deepEqual(listed.entries, []);
  await assert.rejects(access(missing), { code: 'ENOENT' }, 'listing or saving never creates a missing project directory');

  const readMissingRoot = await call('panel_fs_read', { root: missing, relative_path: 'a.js' });
  assert.equal(readMissingRoot.isError, true);
});

test('panel_fs_read returns utf-8 and GB18030 text, images, and rejects binary and oversized files without writing', async t => {
  const project = await mkdtemp(join(tmpdir(), 'fs-preview-'));
  t.after(() => rm(project, { recursive: true, force: true }));
  await writeFile(join(project, 'utf8.js'), 'const msg = "中文😀";\n', 'utf8');
  await writeFile(join(project, 'gbk.csp'), Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x20, 0x31]));
  await writeFile(join(project, 'bin.js'), Buffer.from('var a = 1;\n\0\0\0\0\0\0'));
  await writeFile(join(project, 'big.js'), Buffer.alloc(MAX_PREVIEW_TEXT_BYTES + 1024, 'a'));
  await writeFile(join(project, 'pic.png'), PNG);
  await writeFile(join(project, 'fake.png'), '<script>alert(1)</script>');

  const { call } = await fixture(t, {
    native: createNative({ chooseDirectory: () => ({ ok: true, canceled: false, path: project }) }),
  });
  await call('panel_choose_directory');
  const before = (await readdir(project)).sort();

  const utf8 = (await call('panel_fs_read', { root: project, relative_path: 'utf8.js' })).structuredContent;
  assert.equal(utf8.kind, 'text');
  assert.equal(utf8.origin, 'local');
  assert.equal(utf8.encoding, 'utf-8');
  assert.equal(utf8.text, 'const msg = "中文😀";\n');

  const gbk = (await call('panel_fs_read', { root: project, relative_path: 'gbk.csp' })).structuredContent;
  assert.equal(gbk.kind, 'text');
  assert.equal(gbk.encoding, 'gb18030');
  assert.equal(gbk.text, '中文 1');

  const image = (await call('panel_fs_read', { root: project, relative_path: 'pic.png' })).structuredContent;
  assert.equal(image.kind, 'image');
  assert.equal(image.data_url, `data:image/png;base64,${PNG.toString('base64')}`);

  const binary = await call('panel_fs_read', { root: project, relative_path: 'bin.js' });
  assert.equal(binary.isError, true);
  assert.match(binary.content[0].text, /二进制/);

  const big = await call('panel_fs_read', { root: project, relative_path: 'big.js' });
  assert.equal(big.isError, true);
  assert.match(big.content[0].text, /512 KiB/);

  const fakeImage = await call('panel_fs_read', { root: project, relative_path: 'fake.png' });
  assert.equal(fakeImage.isError, true);

  assert.deepEqual((await readdir(project)).sort(), before, 'read-only preview creates no files or metadata directories');
  assert.ok(!before.includes('.source-intake'));
});

test('chosen local files can be previewed by authorized path while unselected neighbors stay forbidden', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'chosen-prev-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const chosen = await writeSource(dir, 'chosen.js', 'var chosen = true;\n');
  const neighbor = join(dir, 'neighbor.js');
  await writeFile(neighbor, 'var neighbor = true;\n');

  const { call } = await fixture(t, {
    native: createNative({ chooseFiles: () => ({ ok: true, canceled: false, paths: [chosen] }) }),
  });
  assert.equal((await call('panel_fs_read', { path: chosen })).isError, true, 'before selection path is unauthorized');
  await call('panel_choose_files');
  const allowed = (await call('panel_fs_read', { path: chosen })).structuredContent;
  assert.equal(allowed.text, 'var chosen = true;\n');
  assert.equal(allowed.origin, 'local');
  assert.equal((await call('panel_fs_read', { path: neighbor })).isError, true);
});

test('remote staged preview works end-to-end with stage_id and expires cleanly after staged file removal', async t => {
  const key = randomBytes(32);
  const token = randomBytes(32).toString('base64');
  const plain = Buffer.from('Class web.Staged\nMethod Run() { Quit "ok" }\n', 'utf8');
  const fileId = 'c'.repeat(32);
  const session = 'd'.repeat(32);
  const sha = createHash('sha256').update(plain).digest('hex');
  const manifest = {
    version: 1, session, project: '模拟医院', environment: '测试', namespace: 'HIS',
    expiresAt: Math.floor(Date.now() / 1000) + 600,
    files: [{ id: fileId, name: 'web.Staged.cls', size: plain.length, sha256: sha }],
  };
  const fetchImpl = async url => {
    if (url.endsWith('/manifest')) return { status: 200, headers: { get: () => null }, arrayBuffer: async () => encryptPayload(Buffer.from(JSON.stringify(manifest)), key, 'source-exchange/v1/manifest') };
    if (url.includes(`/files/${session}/${fileId}`)) return { status: 200, headers: { get: () => null }, arrayBuffer: async () => encryptPayload(plain, key, `source-exchange/v1/files/${session}/${fileId}`) };
    return { status: 404, headers: { get: () => null }, arrayBuffer: async () => Buffer.alloc(0) };
  };
  const dir = await mkdtemp(join(tmpdir(), 'staged-cfg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'remote-reader.json');
  await writeFile(configPath, JSON.stringify({ baseUrl: DEFAULT_REMOTE_BASE_URL, readerToken: token, sharedKey: key.toString('base64') }));
  const { call } = await fixture(t, {
    server: { remote: { configPath, tempDir: join(dir, 'remote-tmp'), fetchImpl } },
  });
  assert.equal((await call('panel_remote_manifest')).isError, undefined);
  const pulled = (await call('panel_remote_fetch', { session, ids: [fileId] })).structuredContent;
  assert.equal(pulled.items.length, 1);
  const item = pulled.items[0];
  assert.match(item.stage_id, /^[0-9a-f-]{36}$/);

  const viaStage = (await call('panel_fs_read', { stage_id: item.stage_id })).structuredContent;
  assert.equal(viaStage.origin, 'staged');
  assert.equal(viaStage.kind, 'text');
  assert.equal(viaStage.text, plain.toString('utf8'));

  const viaPath = (await call('panel_fs_read', { path: item.path })).structuredContent;
  assert.equal(viaPath.origin, 'staged');
  assert.equal(viaPath.text, plain.toString('utf8'));

  const outside = join(dir, 'not-staged.txt');
  await writeFile(outside, 'outside');
  assert.equal((await call('panel_fs_read', { path: outside })).isError, true);

  await rm(item.path);
  const afterDelete = await call('panel_fs_read', { stage_id: item.stage_id });
  assert.equal(afterDelete.isError, true);
  assert.match(afterDelete.content[0].text, /过期|清理/);
});

test('fs tools are app-only and schemas reject extra fields and invalid ranges', async t => {
  const { client } = await fixture(t);
  const { tools } = await client.listTools();
  for (const name of ['panel_fs_list', 'panel_fs_read']) {
    const tool = tools.find(item => item.name === name);
    assert.ok(tool);
    assert.deepEqual(tool._meta.ui.visibility, ['app']);
    assert.equal(tool.annotations.readOnlyHint, true);
  }
  const extra = await client.callTool({ name: 'panel_fs_list', arguments: { root: 'C:\\tmp', evil: 1 } });
  assert.equal(extra.isError, true);
  const badLimit = await client.callTool({ name: 'panel_fs_list', arguments: { root: 'C:\\tmp', limit: 0 } });
  assert.equal(badLimit.isError, true);
  const empty = await client.callTool({ name: 'panel_fs_read', arguments: {} });
  assert.equal(empty.isError, true);
});
