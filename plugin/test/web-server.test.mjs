import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, access, writeFile, mkdir, symlink } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startWeb } from '../web-server.mjs';
import { panelHtml } from '../server.mjs';
import { createNative, previewArgs, PYTHON, waitFor } from './helpers.mjs';

import { createCipheriv, createHash, randomBytes } from 'node:crypto';

async function webFixture(t, remote = {}) {
  const temp = await mkdtemp(join(tmpdir(), 'source-intake-web-test-'));
  const native = createNative();
  const service = await startWeb({
    remote: { configPath: join(temp, 'remote.json'), tempDir: temp, allowTestBaseUrl: true, ...remote },
    settingsDir: join(temp, 'settings'), native, python: PYTHON,
    bos: { status: () => ({ configured: false }), async close() {} },
    orcaLauncher: async () => { throw new Error('no launcher in tests'); } });
  t.after(async () => {
    await service.close();
    await rm(temp, { recursive: true, force: true });
  });
  const { origin, hash, hostname } = new URL(service.url);
  assert.equal(hostname, '127.0.0.1');
  const headers = { origin, authorization: 'Bearer ' + hash.slice(1), 'content-type': 'application/json' };
  const post = (route, data = {}, extra = {}) => fetch(origin + route, {
    method: 'POST', body: typeof data === 'string' ? data : JSON.stringify(data), headers: { ...headers, ...extra },
  });
  const create = async () => {
    const response = await post('/session');
    assert.equal(response.status, 201);
    const { session } = await response.json();
    const rpc = (name, args = {}) => post('/rpc', { session, name, arguments: args });
    return { session, rpc, call: async (...args) => {
      const response = await rpc(...args);
      assert.equal(response.status, 200);
      return response.json();
    } };
  };
  return { temp, service, native, origin, hash, create, post };
}

test('loopback serves exactly the Codex panel, without leaking its launch credential or local paths', async t => {
  const { origin, hash, native } = await webFixture(t);
  for (const path of ['/', '/host.js', '/panel']) {
    const response = await fetch(origin + path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    assert.ok(response.headers.get('content-security-policy'));
    const text = await response.text();
    assert.ok(!text.includes(hash.slice(1)));
    if (path === '/panel') {
      assert.equal(text, await panelHtml());
      const policy = response.headers.get('content-security-policy');
      const source = text.match(/<script type="module">([\s\S]*?)<\/script>/)[1].replace(/\r\n?/g, '\n');
      assert.ok(policy.includes("'sha256-" + createHash('sha256').update(source).digest('base64') + "'"));
      assert.ok(!policy.includes("script-src 'unsafe-inline'"));
    }
  }
  assert.equal((await fetch(origin + '/server.mjs')).status, 404);
  assert.deepEqual(native.calls, []);
});

test('web refuses other hosts, cross-origin, malformed, unauthorized and non-panel calls', async t => {
  const { origin, create, post } = await webFixture(t);
  const status = await new Promise((resolve, reject) => {
    const req = request(origin, { headers: { Host: 'invalid.example' } }, res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 403);
  for (const override of [{ origin: 'null' }, { origin: 'https://example.invalid' }, { authorization: '' }, { authorization: 'Bearer invalid' }]) {
    assert.equal((await post('/session', {}, override)).status, 403);
  }
  assert.equal((await post('/session', {}, { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await post('/session', '{')).status, 400);
  assert.equal((await post('/session', [])).status, 400);
  assert.equal((await post('/rpc', { session: 'expired' })).status, 410);
  const { rpc } = await create();
  for (const name of ['open_panel', 'intake_apply', 'panel_unknown']) assert.equal((await rpc(name)).status, 403);
  assert.equal((await rpc('panel_state', [])).status, 400);
});

test('HTTP → MCP → Python previews and imports UTF-8, isolates tabs and rejects replay', async t => {
  const { temp, create, post, native } = await webFixture(t);
  const first = await create();
  const second = await create();
  assert.notEqual(first.session, second.session);
  const project = join(temp, '临时项目');
  const source = 'const text = "保持原文";\r\n';
  const args = previewArgs(project, [{ text: source, filename: 'demo.js' }], { profile: 'flat', routes: {} });
  const saved = await first.call('panel_save_settings', { root: project, project_name: '单元测试项目', profile: 'flat', routes: {} });
  assert.ok(saved.structuredContent.settings.recent_roots.includes(project));
  const state = await second.call('panel_state');
  assert.ok(state.structuredContent.settings.recent_roots.includes(project));
  const planned = await first.call('panel_preview', args);
  assert.ok(planned.structuredContent?.preview_id, planned.content?.[0]?.text);
  const input = { preview_id: planned.structuredContent.preview_id, conflict: 'skip' };
  assert.equal((await second.call('panel_import', input)).isError, true);
  await assert.rejects(access(project), { code: 'ENOENT' });
  const applied = await first.call('panel_import', input);
  assert.equal(applied.structuredContent?.ok, true, applied.content?.[0]?.text);
  assert.equal(await readFile(join(project, 'demo.js'), 'utf8'), source);
  const tree = await first.call('panel_fs_list', { root: project });
  assert.ok(tree.structuredContent.entries.some(e => e.name === 'demo.js'));
  const preview = await first.call('panel_fs_read', { root: project, relative_path: 'demo.js' });
  assert.equal(preview.structuredContent.text, source);
  assert.equal((await first.call('panel_import', input)).isError, true);
  assert.equal((await post('/close', { session: first.session })).status, 200);
  assert.equal((await first.rpc('panel_state')).status, 410);
  assert.equal((await second.rpc('panel_state')).status, 200);
  assert.deepEqual(native.calls, []);
});

test('web shutdown releases its port, invalidates sessions and is idempotent', async t => {
  const { service, origin, create } = await webFixture(t);
  await create();
  await Promise.all([service.close(), service.close()]);
  await assert.rejects(fetch(origin + '/'));
});

test('concurrent project saves from multiple Web sessions keep all projects, independent of recent limit', async t => {
  const { create, temp } = await webFixture(t);
  const tabs = await Promise.all([create(), create()]);
  const projects = Array.from({ length: 12 }, (_, i) => join(temp, '项目' + i));
  const saves = await Promise.all(projects.map((root, i) => tabs[i % 2].call('panel_save_settings', { root, project_name: '同名项目' })));
  assert.ok(saves.every(res => !res.isError));
  const { settings } = (await tabs[0].call('panel_state')).structuredContent;
  assert.deepEqual(Object.values(settings.projects).map(p => p.root).sort(), projects.sort());
  assert.equal(settings.recent_roots.length, 8);
});

test('Web handles a 228-file remote manifest and stages only the requested five files', async t => {
  const key = randomBytes(32);
  const source = Buffer.from('// 模拟源码\r\n', 'utf8');
  const batch = randomBytes(16).toString('hex');
  const files = Array.from({ length: 228 }, (_, i) => ({
    id: randomBytes(16).toString('hex'), name: 'imedical/web/csp/demo' + i + '.js',
    size: source.length, sha256: createHash('sha256').update(source).digest('hex'),
  }));
  const manifest = Buffer.from(JSON.stringify({ version: 1, session: batch, project: '模拟项目', environment: '本机测试',
    namespace: 'TEST', expiresAt: Math.floor(Date.now() / 1000) + 600, files }));
  const requests = [];
  const ctx = await webFixture(t, { fetchImpl: async url => {
    const path = new URL(url).pathname.slice(1);
    requests.push(path);
    const plain = path.endsWith('/manifest') ? manifest : source;
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(path));
    return new Response(Buffer.concat([iv, cipher.update(plain), cipher.final(), cipher.getAuthTag()]));
  } });
  await writeFile(join(ctx.temp, 'remote.json'), JSON.stringify({
    baseUrl: 'http://127.0.0.1:12345/source-exchange/v1', readerToken: randomBytes(32).toString('base64'), sharedKey: key.toString('base64'),
  }));
  const { call, session } = await ctx.create();
  const listed = await call('panel_remote_manifest');
  assert.equal(listed.structuredContent?.files.length, 228, listed.content[0].text.slice(0, 200));
  const ids = [0, 17, 91, 196, 227].map(i => files[i].id);
  const result = await call('panel_remote_fetch', { session: batch, ids });
  assert.equal(result.structuredContent?.items.length, 5, result.content[0].text.slice(0, 200));
  assert.equal(requests.length, 6);
  for (const item of result.structuredContent.items) assert.deepEqual(await readFile(item.path), source);
  const { stage_id } = result.structuredContent.items[0];
  assert.ok(stage_id);
  const staged = await call('panel_fs_read', { stage_id });
  assert.equal(staged.structuredContent.text, source.toString('utf8'));
  assert.equal(staged.structuredContent.origin, 'staged');
  const other = await ctx.create();
  assert.equal((await other.call('panel_fs_read', { stage_id })).isError, true);
  await ctx.post('/close', { session });
  await waitFor(async () => !(await access(result.structuredContent.items[0].path).then(() => true, () => false)), 'temporary files removed');
});

test('Web tree is lazy, directory-first and read-only, including missing projects and junctions', async t => {
  const { create, temp } = await webFixture(t);
  const { call } = await create();
  const root = join(temp, '树测试');
  const list = args => call('panel_fs_list', { root, ...args });
  const read = relative_path => call('panel_fs_read', { root, relative_path });
  assert.equal((await list({})).isError, true);
  await call('panel_save_settings', { root, project_name: '树测试' });
  assert.equal((await list({})).structuredContent?.exists, false);
  await assert.rejects(access(root), { code: 'ENOENT' });
  await mkdir(join(root, '目录', '子目录'), { recursive: true });
  const code = '<script>示例文本</script>\r\n';
  await writeFile(join(root, '目录', '子目录', 'demo.csp'), code);
  await Promise.all(Array.from({ length: 229 }, (_, i) => writeFile(join(root, 'f' + i + '.js'), 'const i=' + i)));
  const page = (await list({})).structuredContent;
  assert.equal(page.total, 230);
  assert.equal(page.entries.length, 200);
  assert.equal(page.entries[0].name, '目录');
  const next = (await list({ offset: page.next_offset })).structuredContent;
  assert.equal(next.next_offset, null);
  assert.equal(new Set([...page.entries, ...next.entries].map(e => e.name)).size, page.total);
  assert.equal((await read('目录/子目录/demo.csp')).structuredContent.text, code);
  assert.equal((await read('../settings/panel-settings.json')).isError, true);
  assert.equal((await call('panel_fs_read', { path: join(temp, 'settings', 'panel-settings.json') })).isError, true);
  await symlink(join(temp, 'settings'), join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await list({ relative_path: 'link' })).isError, true);
  assert.equal((await read('link/panel-settings.json')).isError, true);
  await assert.rejects(access(join(root, '.source-intake')), { code: 'ENOENT' });
});

test('a saved, not-yet-created root cannot silently become a directory junction', async t => {
  const { create, temp } = await webFixture(t);
  const { call } = await create();
  const root = join(temp, '待建项目');
  await call('panel_save_settings', { root });
  const other = join(temp, '其他项目');
  await mkdir(other);
  await writeFile(join(other, 'example.js'), 'const another = 1;');
  await symlink(other, root, process.platform === 'win32' ? 'junction' : 'dir');
  const list = await call('panel_fs_list', { root });
  const read = await call('panel_fs_read', { root, relative_path: 'example.js' });
  assert.equal(list.isError, true);
  assert.equal(read.isError, true);
});
