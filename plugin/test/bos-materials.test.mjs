import test from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { collectBosMaterials, buildBosRawRecordSnapshot, downloadBosMaterial, extractBosMaterials, validateTrustedBosFileUrl } from '../bos-materials.mjs';
import { fixture } from './helpers.mjs';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6s8AAAAASUVORK5CYII=', 'base64');
const TRUSTED = 'https://xt.imedway.com/ylxt/FtpFile/';
const response = bytes => new Response(bytes, { status: 200, headers: { 'content-type': 'application/octet-stream' } });

function rejectsCode(fn, code) {
  return assert.rejects(Promise.resolve().then(fn), error => {
    assert.equal(error.name, 'BosMaterialError');
    assert.equal(error.code, code);
    return true;
  });
}

test('BOS trusted file URL validation rejects untrusted hosts, paths, credentials and traversal', () => {
  const ok = validateTrustedBosFileUrl('https://xt.imedway.com/ylxt/FtpFile/1001/a.png?x=1');
  assert.equal(ok.origin, 'https://xt.imedway.com');
  assert.equal(ok.pathname, '/ylxt/FtpFile/1001/a.png');
  assert.equal(ok.hash, '');
  validateTrustedBosFileUrl('https://XT.IMEDWAY.COM/ylxt/FtpFile/%E9%9C%80%E6%B1%82.docx');
  validateTrustedBosFileUrl('https://xt.imedway.com:443/ylxt/FtpFile/a.docx');

  const rejected = [
    ['INVALID_URL', ''],
    ['INVALID_URL', 'not a url'],
    ['INVALID_URL', 'https://xt.imedway.com/ylxt/FtpFile/a b.png'],
    ['UNTRUSTED_URL', 'http://xt.imedway.com/ylxt/FtpFile/a.png'],
    ['UNTRUSTED_URL', 'https://evil.example/ylxt/FtpFile/a.png'],
    ['UNTRUSTED_URL', 'https://sub.xt.imedway.com/ylxt/FtpFile/a.png'],
    ['UNTRUSTED_URL', 'https://xt.imedway.com.evil.example/ylxt/FtpFile/a.png'],
    ['UNTRUSTED_URL', 'https://xt.imedway.com:1443/ylxt/FtpFile/a.png'],
    ['UNTRUSTED_URL', 'https://user:pass@xt.imedway.com/ylxt/FtpFile/a.png'],
    ['UNTRUSTED_URL', 'https://xt.imedway.com/other/FtpFile/a.png'],
    ['UNTRUSTED_URL', 'https://xt.imedway.com/ylxt/FtpFile/'],
    ['UNTRUSTED_URL', 'https://xt.imedway.com/ylxt/FtpFile/../secret.txt'],
    ['UNTRUSTED_URL', 'https://xt.imedway.com/ylxt/FtpFile/%2e%2e/secret.txt'],
    ['UNTRUSTED_URL', 'https://xt.imedway.com/ylxt/FtpFile/a%2fb.png'],
    ['UNTRUSTED_URL', 'https://xt.imedway.com/ylxt/FtpFile/a%5cb.png'],
    ['UNTRUSTED_URL', 'https://xt.imedway.com/ylxt/FtpFile/dir//a.png'],
    ['UNTRUSTED_URL', 'https://xt.imedway.com/ylxt/FtpFile/dir/'],
  ];
  for (const [code, value] of rejected) {
    assert.throws(() => validateTrustedBosFileUrl(value), error => error.code === code, `${code}: ${value}`);
  }
});

test('BOS extraction handles description images and attachment metadata with dedupe and safe names', () => {
  const image = `${TRUSTED}101/%E6%88%AA%E5%9B%BE.png?a=1&b=2`;
  const recordA = {
    '需求号': 101,
    '描述': `<p>说明</p><img data-src="bad" src="${TRUSTED}101/%E6%88%AA%E5%9B%BE.png?a=1&amp;b=2" onerror="x">`
      + `<img src='${image}'><img src="http://xt.imedway.com/ylxt/FtpFile/101/bad.png">`
      + `<img src="https://evil.example/ylxt/FtpFile/101/bad.png">`,
    '附件': [],
    '审批意见': '同意',
  };
  const extractedA = extractBosMaterials(recordA);
  assert.equal(extractedA.candidates.length, 1);
  assert.equal(extractedA.candidates[0].url, image);
  assert.equal(extractedA.candidates[0].filename, '截图.png');
  assert.equal(extractedA.candidates[0].source, 'description-image');
  const repeated = extractBosMaterials({ ...recordA, 附件: [{ 附件: '原图.png', 链接: image }] });
  assert.deepEqual(repeated.candidates.map(item => item.filename), ['原图.png']);
  assert.deepEqual(extractedA.skipped.map(item => item.code), ['UNTRUSTED_URL', 'UNTRUSTED_URL']);

  const docxUrl = `${TRUSTED}102/%E9%9C%80%E6%B1%82%E8%AF%B4%E6%98%8E.docx`;
  const recordB = {
    '需求号': 102,
    '描述': '无图片',
    '审批意见': '按文档修改',
    '附件': [
      { '附件': '需求说明.docx', '链接': docxUrl, '大小': '12 KB', '上传人': '合成上传人', '上传时间': '2026-01-02 03:04:05' },
      { '附件': '需求说明.docx', '链接': `${TRUSTED}102/需求说明.docx?download=1` },
      { '附件': '缺少链接.xlsx' },
      { '附件': '..\\..\\evil/..\\secret.png', '链接': `${TRUSTED}102/secret.png` },
    ],
  };
  const extractedB = extractBosMaterials(recordB);
  assert.deepEqual(extractedB.candidates.map(item => item.filename), ['需求说明.docx', '需求说明-2.docx', 'secret.png']);
  assert.ok(extractedB.candidates.every(item => item.source === 'attachment'));
  assert.deepEqual(extractedB.candidates.map(item => item.attachment_index), [0, 1, 3]);
  assert.deepEqual(extractedB.skipped.map(item => item.code), ['MISSING_URL']);
  assert.equal(extractedB.skipped[0].filename, '缺少链接.xlsx');
});

test('BOS raw record snapshot is UTF-8 JSON with full fields and truncation note', () => {
  const record = {
    '需求号': 102,
    '标题': '合成标题',
    '描述': '合成描述',
    '操作时间': '2026-01-02 03:04:05',
    '审批意见': '同意，含 <script> 字符也只作为文本',
    '附件': [{ '附件': '需求说明.docx', '链接': `${TRUSTED}102/需求说明.docx`, '大小': '12 KB', '上传人': '合成上传人', '上传时间': '2026-01-02 03:04:05' }],
  };
  const snapshot = buildBosRawRecordSnapshot(record, { truncated: true, now: new Date('2026-12-16T01:02:03Z') });
  assert.equal(snapshot.filename, 'BOS原始记录-102.json');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(snapshot.bytes);
  const parsed = JSON.parse(text);
  assert.equal(parsed.schema_version, 1);
  assert.equal(parsed.kind, 'bos_raw_record');
  assert.equal(parsed.source, 'BOS');
  assert.equal(parsed.captured_at, '2026-12-16T01:02:03.000Z');
  assert.equal(parsed.truncated, true);
  assert.match(parsed.note, /截断/);
  assert.deepEqual(parsed.record, record);

  const full = buildBosRawRecordSnapshot(record, { truncated: false });
  assert.equal(JSON.parse(full.bytes.toString('utf8')).truncated, false);
  assert.equal('note' in JSON.parse(full.bytes.toString('utf8')), false);

  assert.throws(() => buildBosRawRecordSnapshot('bad'), error => error.code === 'INVALID_RECORD');
  assert.throws(() => buildBosRawRecordSnapshot({ '需求号': 1, huge: 'x'.repeat(200_001) }), error => error.code === 'RECORD_TOO_LARGE');
  const weird = buildBosRawRecordSnapshot({ '需求号': '../a b' });
  assert.doesNotMatch(weird.filename, /[\\/]/);
  assert.match(weird.filename, /^BOS原始记录-[A-Za-z0-9._-]+\.json$/);
});

test('BOS download only fetches trusted URLs without credentials and rejects redirects and HTTP errors', async () => {
  const calls = [];
  const bytes = Buffer.from('synthetic-binary\x00\xff', 'latin1');
  const downloaded = await downloadBosMaterial(`${TRUSTED}a/file.bin`, {
    timeoutMs: 1000,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return new Response(bytes, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    },
  });
  assert.deepEqual(downloaded.bytes, bytes);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.redirect, 'manual');
  assert.equal(calls[0].init.credentials, 'omit');
  assert.deepEqual(Object.keys(calls[0].init.headers), ['Accept']);
  assert.ok(calls[0].init.signal instanceof AbortSignal);

  let fetched = 0;
  for (const bad of ['http://xt.imedway.com/ylxt/FtpFile/a', 'https://evil.example/ylxt/FtpFile/a', 'https://xt.imedway.com/ylxt/FtpFile/../a']) {
    await rejectsCode(() => downloadBosMaterial(bad, { fetchImpl: async () => { fetched++; return response(bytes); } }), 'UNTRUSTED_URL');
  }
  assert.equal(fetched, 0, 'untrusted URLs are rejected before any network call');

  await rejectsCode(() => downloadBosMaterial(`${TRUSTED}a`, { fetchImpl: async () => new Response('redirect', { status: 302, headers: { location: 'https://evil.example/' } }) }), 'REDIRECT');
  await rejectsCode(() => downloadBosMaterial(`${TRUSTED}a`, { fetchImpl: async () => ({ status: 200, redirected: true, body: null }) }), 'REDIRECT');
  await rejectsCode(() => downloadBosMaterial(`${TRUSTED}a`, { fetchImpl: async () => new Response('upstream-sensitive-body', { status: 500 }) }), 'HTTP_STATUS');
  await rejectsCode(() => downloadBosMaterial(`${TRUSTED}a`, { fetchImpl: async () => new Response('', { status: 404 }) }), 'HTTP_STATUS');
  await rejectsCode(() => downloadBosMaterial(`${TRUSTED}a`, { fetchImpl: async () => { throw new Error('secret connection detail'); } }), 'CONNECTION');
  await rejectsCode(() => downloadBosMaterial(`${TRUSTED}a`, { fetchImpl: async () => new Response('') }), 'UNSUPPORTED');
  await rejectsCode(() => downloadBosMaterial(`${TRUSTED}a`, { fetchImpl: async () => new Response('<html>登录页</html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }) }), 'UNSUPPORTED');
});

test('BOS download enforces size, count, timeout limits and keeps partial success', async () => {
  const noBodyRead = {
    status: 200,
    headers: new Headers({ 'content-length': '100' }),
    body: null,
    arrayBuffer() { throw new Error('body must not be read after content-length rejection'); },
  };
  await rejectsCode(() => downloadBosMaterial(`${TRUSTED}big.bin`, { maxBytes: 10, fetchImpl: async () => noBodyRead }), 'TOO_LARGE');

  const streaming = () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(8));
      controller.enqueue(new Uint8Array(8));
      controller.close();
    },
  }));
  await rejectsCode(() => downloadBosMaterial(`${TRUSTED}stream.bin`, { maxBytes: 10, fetchImpl: async () => streaming() }), 'TOO_LARGE');

  let aborted = false;
  await rejectsCode(() => downloadBosMaterial(`${TRUSTED}slow.bin`, {
    timeoutMs: 25,
    fetchImpl: (url, init) => new Promise(() => {
      init.signal.addEventListener('abort', () => { aborted = true; });
    }),
  }), 'TIMEOUT');
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(aborted, true);

  const record = {
    '需求号': 300,
    '描述': `<img src="${TRUSTED}300/a.png"><img src="${TRUSTED}300/b.png">`,
    '附件': [{ '附件': '文档.docx', '链接': `${TRUSTED}300/c.docx` }],
  };
  const many = await collectBosMaterials(record, {
    maxFiles: 1,
    fetchImpl: async () => response(Buffer.from('1234')),
  });
  assert.equal(many.items.length, 1);
  assert.ok(many.failures.some(item => item.code === 'TOO_MANY'));

  const total = await collectBosMaterials(record, {
    maxTotalBytes: 5,
    fetchImpl: async () => response(Buffer.from('1234')),
  });
  assert.equal(total.items.length, 1);
  assert.equal(total.failures.filter(item => item.code === 'TOTAL_TOO_LARGE').length, 2);

  const single = await collectBosMaterials(record, {
    maxFileBytes: 3,
    fetchImpl: async () => response(Buffer.from('1234')),
  });
  assert.equal(single.items.length, 0);
  assert.equal(single.failures.filter(item => item.code === 'TOO_LARGE').length, 3);

  let fetches = 0;
  const partial = await collectBosMaterials(record, {
    fetchImpl: async url => {
      fetches++;
      if (url.endsWith('/b.png')) return new Response('missing', { status: 404 });
      return response(Buffer.from(`ok:${url.split('/').pop()}`));
    },
  });
  assert.equal(fetches, 3);
  assert.deepEqual(partial.items.map(item => item.filename), ['a.png', '文档.docx']);
  assert.equal(partial.failures.length, 1);
  assert.equal(partial.failures[0].code, 'HTTP_STATUS');
  assert.equal(partial.failures[0].filename, 'b.png');
});

test('panel BOS collect stages UTF-8 snapshot and attachments, authorizes preview and cleans temp files', async t => {
  const fetched = [];
  const docx = Buffer.from('PK\x03\x04synthetic-docx', 'latin1');
  const record = {
    '需求号': 501,
    '标题': '合成附件需求',
    '描述': `<p>见图片</p><img src="${TRUSTED}501/shot.png">`,
    '操作时间': '2026-01-02 03:04:05',
    '审批意见': '合成审批意见',
    '附件': [{ '附件': '需求说明.docx', '链接': `${TRUSTED}501/需求说明.docx`, '大小': '20 字节', '上传人': '合成上传人', '上传时间': '2026-01-02 03:04:05' }],
  };
  const { call, server } = await fixture(t, {
    server: {
      bosMaterials: {
        fetchImpl: async (url, init) => {
          fetched.push({ url, init });
          if (url.endsWith('shot.png')) return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
          if (url.endsWith('%E9%9C%80%E6%B1%82%E8%AF%B4%E6%98%8E.docx')) return new Response(docx, { status: 200 });
          return new Response('missing', { status: 404 });
        },
      },
    },
  });
  const collected = (await call('panel_bos_collect', { record, truncated: false, session_id: 'session-bos-materials' })).structuredContent;
  assert.equal(collected.snapshot.filename, 'BOS原始记录-501.json');
  assert.match(collected.snapshot.path, /source-intake-bos-/);
  assert.deepEqual(collected.materials.map(item => item.filename), ['shot.png', '需求说明.docx']);
  assert.equal(collected.failures.length, 0);
  assert.equal(fetched.length, 2);
  assert.ok(fetched.every(item => !item.init.headers?.Authorization && !item.init.headers?.Cookie && item.init.redirect === 'manual'));

  const snapshotBytes = await readFile(collected.snapshot.path);
  const snapshotText = new TextDecoder('utf-8', { fatal: true }).decode(snapshotBytes);
  const snapshot = JSON.parse(snapshotText);
  assert.equal(snapshot.record['审批意见'], '合成审批意见');
  assert.equal(snapshot.record['附件'][0]['上传人'], '合成上传人');
  assert.equal(snapshot.truncated, false);
  assert.deepEqual(await readFile(collected.materials[0].path), PNG);
  assert.deepEqual(await readFile(collected.materials[1].path), docx);

  const imagePreview = await call('panel_image_preview', { path: collected.materials[0].path });
  assert.equal(imagePreview.isError, undefined, imagePreview.content?.[0]?.text);
  assert.equal(imagePreview.structuredContent.mime_type, 'image/png');

  const tempDir = dirname(collected.snapshot.path);
  const replacement = (await call('panel_bos_collect', {
    record: { '需求号': 502, '描述': `<img src="${TRUSTED}502/other.png">` },
    truncated: true,
    session_id: 'session-bos-materials',
  })).structuredContent;
  await assert.rejects(access(collected.snapshot.path), { code: 'ENOENT' });
  await assert.rejects(access(tempDir), { code: 'ENOENT' });
  const replaced = JSON.parse(await readFile(replacement.snapshot.path, 'utf8'));
  assert.equal(replaced.truncated, true);
  assert.match(replaced.note, /截断/);
  assert.equal(replaced.record['需求号'], 502);

  const fetchesBefore = fetched.length;
  const untrusted = (await call('panel_bos_collect', {
    record: {
      '需求号': 503,
      '描述': '<img src="http://xt.imedway.com/ylxt/FtpFile/bad.png"><img src="https://evil.example/ylxt/FtpFile/bad.png">',
      '附件': [{ '附件': '无链接.docx' }],
    },
    session_id: 'session-bos-materials',
  })).structuredContent;
  assert.equal(fetched.length, fetchesBefore, 'untrusted URLs never reach the network');
  assert.ok(untrusted.failures.length >= 3);
  assert.ok(untrusted.failures.every(item => item.code === 'UNTRUSTED_URL' || item.code === 'MISSING_URL'));

  const invalid = await call('panel_bos_collect', { record: 'not-an-object' });
  assert.equal(invalid.isError, true);

  const lastPath = untrusted.snapshot.path;
  const lastDir = dirname(lastPath);
  await server.close();
  await assert.rejects(access(lastPath), { code: 'ENOENT' });
  await assert.rejects(access(lastDir), { code: 'ENOENT' });
  await assert.rejects(access(replacement.snapshot.path), { code: 'ENOENT' });
});
