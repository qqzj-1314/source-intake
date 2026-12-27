#!/usr/bin/env node
// Provision the plugin-side 2.1 hospital administrator identity on the ADMIN workstation only.
// Never run this on a hospital machine. Never writes adminToken or issuerPrivateKey to stdout or preset files.
//
// Recommended secure SSH pipe (token goes straight from server stdout into this script's stdin, never shell history/env):
//   ssh user@cloud-host "sudo python3 /opt/si-exchange-v2/admin_v2.py --db /var/lib/si-exchange-v2/relay-v2.sqlite3 add-admin --label ops-main" \
//     | node scripts/provision-remote-v2-admin.mjs --token-stdin \
//         --base-url https://175.24.204.222/source-exchange/v2 --preset-out ./preset-v21.json

import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { generateIssuerKeyPair, issuerPublicKeyFromPrivate, defaultAdminConfigPath } from '../plugin/remote-v2-admin.mjs';
import { writePrivateFileAtomic, restrictPrivateAcl } from '../plugin/remote-v2-client.mjs';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`未知参数 ${a}`);
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else { out[key] = next; i++; }
  }
  return out;
}

async function readAllStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8').trim();
}

const args = parseArgs(process.argv.slice(2));
if (args.token) {
  console.error('禁止使用 --token 命令行参数（会进入 shell 历史与进程列表）；请改用 --token-stdin 管道或 --token-env。');
  process.exit(2);
}
const baseUrl = String(args['base-url'] || 'https://175.24.204.222/source-exchange/v2').trim();
const relayTlsPin = String(args['relay-tls-pin'] || '').trim().toUpperCase();
try {
  const u = new URL(baseUrl);
  if (u.username || u.password || u.search || u.hash || baseUrl.endsWith('/')) throw new Error('bad url');
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))) {
    throw new Error('https required');
  }
} catch {
  console.error('baseUrl 必须是不带尾斜杠、无账号/查询参数的 HTTPS 地址（本机回环测试可用 HTTP）。');
  process.exit(2);
}
if (relayTlsPin && !/^[0-9A-F]{64}$/.test(relayTlsPin)) {
  console.error('relay-tls-pin 须为 64 位十六进制证书 SHA-256 指纹或留空。');
  process.exit(2);
}

let adminToken = '';
if (args['token-stdin']) {
  const raw = await readAllStdin();
  try {
    const obj = JSON.parse(raw);
    adminToken = typeof obj?.adminToken === 'string' ? obj.adminToken.trim() : '';
  } catch {
    // Tolerate PowerShell encoding-garbled non-ASCII fields around the ASCII adminToken key.
    const m = raw.match(/"adminToken"\s*:\s*"([A-Za-z0-9_-]{24,128})"/);
    adminToken = m ? m[1] : raw.trim();
  }
} else if (args['token-env']) {
  adminToken = String(process.env[args['token-env']] || '').trim();
}
if (!adminToken) {
  console.error('请通过管道 --token-stdin（推荐）或 --token-env <环境变量名> 提供管理令牌；脚本未收到有效输入。');
  process.exit(2);
}
if (!/^[A-Za-z0-9_-]{24,128}$/.test(adminToken)) {
  console.error('管理令牌格式无效（24-128 位字母数字、下划线或连字符）；未写出任何文件。');
  process.exit(2);
}

let issuerPrivateKey = args['issuer-env'] ? String(process.env[args['issuer-env']] || '').trim() : '';
let issuerGenerated = false;
const outPath = resolve(String(args.out || defaultAdminConfigPath()));

if (!issuerPrivateKey) {
  try {
    const prev = JSON.parse(await readFile(outPath, 'utf8'));
    if (prev?.issuerPrivateKey) issuerPrivateKey = prev.issuerPrivateKey;
  } catch { /* no previous config */ }
}
if (!issuerPrivateKey) {
  const kp = generateIssuerKeyPair();
  issuerPrivateKey = kp.issuerPrivateKey;
  issuerGenerated = true;
}

const obj = {
  version: 1, baseUrl, adminToken, issuerPrivateKey,
  ...(args['requester-label'] ? { requesterLabel: String(args['requester-label']).slice(0, 100) } : {}),
};

const computedPub = issuerPublicKeyFromPrivate(issuerPrivateKey);
await mkdir(dirname(outPath), { recursive: true });
restrictPrivateAcl(dirname(outPath), true);
await writePrivateFileAtomic(outPath, JSON.stringify(obj, null, 2));

const hospitalPresetJson = { baseUrl, issuerPublicKey: computedPub, relayTlsPin };
if (args['preset-out']) {
  const presetPath = resolve(String(args['preset-out']));
  // Public preset ONLY (no adminToken / issuerPrivateKey ever included).
  await writeFile(presetPath + '.tmp', JSON.stringify(hospitalPresetJson, null, 2) + '\n', { encoding: 'utf8', mode: 0o644 });
  await rename(presetPath + '.tmp', presetPath);
}

process.stdout.write(JSON.stringify({
  ok: true,
  adminConfigPath: outPath,
  presetOut: args['preset-out'] ? resolve(String(args['preset-out'])) : null,
  issuerPublicKey: computedPub,
  issuerGenerated,
  hospitalPresetJson,
  note: 'admin.json 已按当前用户独占 ACL 写入（令牌与签发私钥不输出到终端、不进院内包、不进前端）。preset-v21.json 仅含公开字段，供 build-v2-packages.py --preset-file 使用。',
}, null, 2) + '\n');
