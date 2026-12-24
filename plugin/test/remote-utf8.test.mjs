import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, previewArgs, PYTHON } from './helpers.mjs';

async function listFilesRecursive(root) {
  const out = [];
  let entries = [];
  try { entries = await readdir(root, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) out.push(...await listFilesRecursive(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

test('remote_utf8 converts UTF-16/32 BOM and GB18030 to BOM-less UTF-8 while snapshots keep original bytes', async t => {
  const { root, call } = await fixture(t);
  const srcDir = join(root, 'remote-staged');
  await mkdir(srcDir, { recursive: true });
  const projectRoot = join(root, 'target-project');

  const u16Text = 'Class web.U16\n{\n// 中文注释\r\nMethod X() { Quit "值" }\r\n}\r\n';
  const u16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(u16Text, 'utf16le')]);
  const u16TextBe = 'var be = "中文";\r\n';
  const beLine = Buffer.from(u16TextBe, 'utf16le');
  const beSwapped = Buffer.alloc(beLine.length);
  for (let i = 0; i < beLine.length; i += 2) { beSwapped[i] = beLine[i + 1]; beSwapped[i + 1] = beLine[i]; }
  const u16beClean = Buffer.concat([Buffer.from([0xfe, 0xff]), beSwapped]);
  const u32Parts = [Buffer.from([0xff, 0xfe, 0x00, 0x00])];
  for (const ch of 'var u32 = "中文32";\n') {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(ch.codePointAt(0));
    u32Parts.push(b);
  }
  const u32le = Buffer.concat(u32Parts);
  const gbText = 'var gb = "中文编码GBK";\r\n';
  const gbBytes = execFileSync(PYTHON, ['-B', '-c', 'import sys; sys.stdout.buffer.write(sys.argv[1].encode("gb18030"))', gbText]);
  const corrupt = Buffer.from([0x76, 0x61, 0x72, 0x20, 0x80, 0x0a]);
  const utf8Text = 'var plain = "原UTF8";\n';
  const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(utf8Text, 'utf8')]);

  const files = [
    { name: 'u16le.js', raw: u16le, expected: Buffer.from(u16Text, 'utf8'), encoding: 'utf-8', re: /UTF-16.*转码为 UTF-8/ },
    { name: 'u16be.js', raw: u16beClean, expected: Buffer.from(u16TextBe, 'utf8'), encoding: 'utf-8', re: /UTF-16.*转码为 UTF-8/ },
    { name: 'u32le.js', raw: u32le, expected: Buffer.from('var u32 = "中文32";\n', 'utf8'), encoding: 'utf-8', re: /UTF-32.*转码为 UTF-8/ },
    { name: 'gbk.js', raw: gbBytes, expected: Buffer.from(gbText, 'utf8'), encoding: 'utf-8', re: /GB18030.*转码为 UTF-8/ },
    { name: 'corrupt.js', raw: corrupt, expected: corrupt, encoding: 'latin-1', re: /保留原始字节未转码/ },
    { name: 'broken-bom.js', raw: Buffer.from([0xef,0xbb,0xbf,0xa1]), expected: Buffer.from([0xef,0xbb,0xbf,0xa1]), encoding: 'gb18030', re: /BOM.*保留原始字节未转码/ },
    { name: 'utf8bom.js', raw: utf8Bom, expected: utf8Bom, encoding: 'utf-8-sig' },
  ];
  const paths = [];
  for (const f of files) {
    const p = join(srcDir, f.name);
    await writeFile(p, f.raw);
    f.path = p;
    paths.push({ path: p, filename: f.name, remote_utf8: true });
  }
  // Control: normal path source of GBK bytes without remote_utf8 must not be converted
  const normalGbkPath = join(srcDir, 'normal-gbk.js');
  await writeFile(normalGbkPath, gbBytes);
  paths.push({ path: normalGbkPath, filename: 'normal-gbk.js' });

  const preview = await call('panel_preview', previewArgs(projectRoot, paths, { work_package: true }));
  assert.equal(preview.isError, undefined, preview.content?.[0]?.text);
  const plan = preview.structuredContent.plan;
  assert.equal(plan.summary.ready, paths.length, JSON.stringify(plan.items.map(i => [i.filename, i.status, i.notes])));
  const byName = new Map(plan.items.map(i => [i.filename, i]));
  for (const f of files) {
    const item = byName.get(f.name);
    assert.equal(item.encoding, f.encoding, `${f.name} encoding`);
    const notesText = (item.notes || []).join('；');
    if (f.re) assert.match(notesText, f.re, `${f.name} note`);
  }
  assert.equal(byName.get('gbk.js').size, Buffer.byteLength(gbText, 'utf8'));
  const normalItem = byName.get('normal-gbk.js');
  assert.equal(normalItem.encoding, 'gb18030');
  assert.ok(!(normalItem.notes || []).some(n => /转码为 UTF-8/.test(n)));

  const imported = await call('panel_import', { preview_id: preview.structuredContent.preview_id, conflict: 'skip' });
  assert.equal(imported.isError, undefined, imported.content?.[0]?.text);
  assert.equal(imported.structuredContent.ok, true, JSON.stringify(imported.structuredContent));

  for (const f of files) {
    const item = byName.get(f.name);
    const written = await readFile(join(projectRoot, item.destination));
    assert.equal(Buffer.compare(written, f.expected), 0, `${f.name} imported bytes`);
  }
  assert.equal(Buffer.compare(await readFile(join(projectRoot, byName.get('normal-gbk.js').destination)), gbBytes), 0);

  // Every original raw byte sequence is preserved verbatim in the originals snapshot area
  const allSnapshotFiles = (await listFilesRecursive(projectRoot)).filter(p => p.split(/[\\/]/).includes('originals'));
  const snapshotBuffers = await Promise.all(allSnapshotFiles.map(p => readFile(p)));
  const originalsToFind = [...files.map(f => f.raw), gbBytes];
  for (const raw of originalsToFind) {
    assert.ok(snapshotBuffers.some(buf => Buffer.compare(buf, raw) === 0), 'original snapshot contains exact original bytes');
  }
});

test('remote_utf8 schema and kernel restrict to path sources and reject non-boolean', async t => {
  const { root, call } = await fixture(t);
  const textUse = await call('panel_preview', previewArgs(root, [{ text: 'var a=1;', filename: 'a.js', remote_utf8: true }]));
  assert.equal(textUse.isError, true);
  assert.match(textUse.content[0].text, /remote_utf8|路径/);

  const attFile = join(root, 'att.js');
  await writeFile(attFile, 'var a = 1;\n');
  const attUse = await call('panel_preview', previewArgs(root, [{ path: attFile, role: 'attachment', remote_utf8: true }]));
  assert.equal(attUse.isError, true);

  const nonBool = await call('panel_preview', previewArgs(root, [{ path: attFile, remote_utf8: 'yes' }]));
  assert.equal(nonBool.isError, true);

  // 201 sources accepted by preview schema and kernel (no 200 source cap)
  const sources201 = Array.from({ length: 201 }, (_, i) => ({ text: `var v${i} = ${i};`, filename: `f${i}.js` }));
  const ok201 = await call('panel_preview', previewArgs(join(root, 'proj-201'), sources201));
  assert.equal(ok201.isError, undefined, ok201.content?.[0]?.text);
  assert.equal(ok201.structuredContent.plan.summary.total, 201);
});
