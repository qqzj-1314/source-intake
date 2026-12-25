// Browser host for the same embedded MCP panel. The launch secret stays outside the iframe.
const frame = document.querySelector('iframe');
const message = document.querySelector('p');
const secret = location.hash.slice(1) || sessionStorage.getItem('source-intake-key');
if (location.hash) {
  history.replaceState(null, '', '/');
  sessionStorage.setItem('source-intake-key', secret);
}
const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + secret };
async function post(path, data) {
  const response = await fetch(path, {
    method: 'POST', credentials: 'omit', headers, body: JSON.stringify(data),
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || '本地服务请求失败');
  return payload;
}
async function connect() {
  if (!secret) throw new Error('请使用启动窗口提供的完整地址打开源码导入。');
  const { session } = await post('/session', {});
  window.addEventListener('message', async event => {
    const request = event.data;
    if (event.source !== frame.contentWindow || event.origin !== location.origin ||
        request?.jsonrpc !== '2.0' || request.id === undefined) return;
    const send = payload => frame.contentWindow.postMessage({ jsonrpc: '2.0', id: request.id, ...payload }, location.origin);
    if (request.method === 'ui/initialize') {
      send({ result: { protocolVersion: '2026-01-26', hostContext: {
        theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
      } } });
    } else if (request.method === 'tools/call') {
      try {
        const result = await post('/rpc', { session, name: request.params?.name, arguments: request.params?.arguments ?? {} });
        send({ result });
      } catch (error) {
        send({ error: { code: -32000, message: error.message } });
      }
    } else {
      send({ error: { code: -32601, message: '不支持的面板请求' } });
    }
  });
  window.addEventListener('pagehide', event => {
    if (!event.persisted) {
      fetch('/close', { method: 'POST', headers, body: JSON.stringify({ session }), keepalive: true }).catch(() => {});
    }
  });
  frame.src = '/panel';
  frame.hidden = false;
  message.hidden = true;
}
connect().catch(error => { message.textContent = error.message; });
