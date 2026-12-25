import { createServer as httpServer } from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer, panelHtml, PANEL_URI } from './server.mjs';
import { detectPython } from './engine.mjs';
import { checkNodeVersion } from './runtime-paths.mjs';

const hostHtml = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>源码导入</title>
<style>html,body,iframe{height:100%;width:100%;border:0;margin:0}body{color-scheme:light dark;background:Canvas;color:CanvasText;overflow:hidden}p{padding:24px;font:15px system-ui}</style>
</head><body><p role="status">正在连接本地服务…</p><iframe hidden title="源码导入"></iframe>
<script src="/host.js"></script></body></html>`;
const limit = 32 * 1024 * 1024;
const maxSessions = 12;
const idleMs = 12 * 60 * 60 * 1000;

async function createSession(options) {
  const server = await createServer(options);
  const client = new Client({ name: 'source-intake-web', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const close = async () => {
    await server.close().finally(() => client.close());
  };
  try {
    await server.connect(a);
    await client.connect(b);
    const { tools } = await client.listTools();
    const allowed = new Set(tools.filter(({ name, _meta }) =>
      name.startsWith('panel_') && _meta?.ui?.resourceUri === PANEL_URI &&
      _meta.ui.visibility?.length === 1 && _meta.ui.visibility[0] === 'app').map(tool => tool.name));
    return { allowed, client, close, touched: Date.now(), active: 0 };
  } catch (error) {
    await close();
    throw error;
  }
}

// Never serve the project directory or put the bearer credential in a response.
export async function startWeb({ port = 0, ...options } = {}) {
  checkNodeVersion();
  const token = randomBytes(32).toString('base64url');
  const [panel, hostScript, python] = await Promise.all([
    panelHtml(), readFile(new URL('web-host.js', import.meta.url)), options.python || detectPython(),
  ]);
  // Hash the actual embedded script, accounting for the HTML parser's newline normalization.
  const scripts = [...panel.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  const scriptPolicy = scripts.map(([, source]) => {
    const hash = createHash('sha256').update(source.replace(/\r\n?/g, '\n')).digest('base64');
    return "'sha256-" + hash + "'";
  }).join(' ');
  const sessions = new Map();
  // Each MCP connection has its own SettingsStore but writes the same user files.
  let saves = Promise.resolve();
  function dispatch(client, name, args) {
    const call = () => client.callTool({ name, arguments: args }, undefined, { timeout: 310000 });
    if (name !== 'panel_save_settings' && name !== 'panel_save_prompts') return call();
    const task = saves.then(call);
    saves = task.catch(() => {});
    return task;
  }
  let origin, authority, creating = 0;
  async function release(key) {
    const entry = sessions.get(key);
    if (!entry) return;
    sessions.delete(key);
    if (entry.active === 0) await entry.close();
  }
  const http = httpServer({ requestTimeout: 30000, headersTimeout: 10000 }, async (req, res) => {
    const send = (status, data, type = 'application/json') => {
      res.writeHead(status, { 'Content-Type': type + '; charset=utf-8' });
      res.end(type === 'application/json' ? JSON.stringify(data) : data);
    };
    const reject = (status, error) => send(status, { error });
    const inPanel = req.url === '/panel';
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', inPanel ? 'SAMEORIGIN' : 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; " +
      (inPanel ? "frame-ancestors 'self'; script-src " + scriptPolicy + "; img-src data: blob:" :
        "frame-ancestors 'none'; frame-src 'self'; script-src 'self'; connect-src 'self'"));
    try {
      if (req.headers.host !== authority) return reject(403, '主机地址不符');
      if (req.method === 'GET') {
        if (req.url === '/') return send(200, hostHtml, 'text/html');
        if (req.url === '/host.js') return send(200, hostScript, 'text/javascript');
        if (inPanel) return send(200, panel, 'text/html');
        return reject(404, '未找到资源');
      }
      if (req.method !== 'POST' || !['/session', '/rpc', '/close'].includes(req.url)) return reject(405, '不支持的请求');
      if (req.headers.origin !== origin || req.headers.authorization !== 'Bearer ' + token) return reject(403, '请从本次启动窗口重新打开完整地址');
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return reject(415, '仅接受 JSON');
      if (Number(req.headers['content-length']) > limit) return reject(413, '请求超过 32 MiB');
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > limit) return reject(413, '请求超过 32 MiB');
        chunks.push(chunk);
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { return reject(400, '无效 JSON'); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return reject(400, '请求格式不正确');
      if (req.url === '/session') {
        if (sessions.size + creating >= maxSessions) return reject(429, '打开的页面太多，请关闭闲置页面后重试');
        creating++;
        try {
          const key = randomUUID();
          sessions.set(key, await createSession({ ...options, python }));
          return send(201, { session: key });
        } finally { creating--; }
      }
      const entry = sessions.get(body.session);
      if (!entry) return reject(410, '本次会话已结束，请刷新页面');
      if (req.url === '/close') {
        await release(body.session);
        return send(200, { closed: true });
      }
      const { name, arguments: args } = body;
      if (!entry.allowed.has(name)) return reject(403, '该工具不属于面板');
      if (!args || typeof args !== 'object' || Array.isArray(args)) return reject(400, '参数格式不正确');
      entry.active++;
      try {
        const result = await dispatch(entry.client, name, args);
        return send(200, result);
      } finally {
        entry.active--;
        entry.touched = Date.now();
        if (!entry.active && !sessions.has(body.session)) await entry.close();
      }
    } catch {
      if (!res.headersSent && !res.destroyed) reject(500, '本地服务调用失败，请检查启动窗口或重新打开面板');
    }
  });
  await new Promise((resolve, reject) => {
    http.once('error', reject);
    http.listen(port, '127.0.0.1', resolve);
  });
  authority = '127.0.0.1:' + http.address().port;
  origin = 'http://' + authority;
  const sweep = setInterval(() => {
    for (const [key, entry] of sessions) {
      if (!entry.active && Date.now() - entry.touched > idleMs) void release(key).catch(() => {});
    }
  }, 60000).unref();
  let closing;
  return {
    url: origin + '/#' + token,
    close() {
      return closing ??= (async () => {
        clearInterval(sweep);
        await new Promise(resolve => http.close(resolve));
        await Promise.all([...sessions.keys()].map(release));
      })();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const web = await startWeb();
  console.log('源码导入 · 仅限本机，地址含临时访问令牌，请勿转发。');
  console.log(web.url);
  console.log('请保留此窗口。按 Ctrl+C 停止服务。');
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => {
    web.close().catch(error => { console.error(error.message); process.exitCode = 1; });
  });
  if (process.argv.includes('--open')) {
    const [command, ...args] = process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler']
      : [process.platform === 'darwin' ? 'open' : 'xdg-open'];
    const child = spawn(command, [...args, web.url], { stdio: 'ignore', windowsHide: true });
    child.on('error', () => console.error('请手动打开上方地址。'));
    child.unref();
  }
}
