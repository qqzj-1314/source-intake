import { createHash } from 'node:crypto';

export const PANEL_SCHEME = 'si-panel';
export const PANEL_URL = 'si-panel://panel/panel.html';

const DESKTOP_PANEL_CSS = `
.app-header, #left-pane, .tab-bar, #right-pane, .app-footer { display: none !important; }
.sheet { height: 100% !important; width: 100% !important; }
.workspace, .workspace.left-collapsed, .workspace.right-collapsed { display: block !important; height: 100% !important; min-height: 0 !important; }
.center-pane { height: 100% !important; min-height: 0 !important; width: 100% !important; }
.tab-panel { height: 100% !important; overflow: auto !important; }
#tab-panel-requirement .bos-query { display: none !important; }
`;

const DESKTOP_BRIDGE_SCRIPT = `
const siBridge = window.__siBridge;
if (siBridge) {
  const postToHost = message => window.parent.postMessage({ jsonrpc: '2.0', siBridge: true, ...message }, '*');
  siBridge.onChange(() => {
    postToHost({ type: 'changed', snapshot: siBridge.getSnapshot() });
  });
  window.addEventListener('message', async event => {
    if (event.source !== window.parent) return;
    const data = event.data;
    if (!data || data.jsonrpc !== '2.0' || data.siBridge !== true || data.id === undefined) return;
    const id = data.id;
    try {
      const result = data.action === 'snapshot'
        ? siBridge.getSnapshot()
        : await siBridge.action(data.action, data.args || {});
      event.source.postMessage({ jsonrpc: '2.0', siBridge: true, id, result }, '*');
    } catch (error) {
      event.source.postMessage({
        jsonrpc: '2.0', siBridge: true, id,
        error: { code: -32000, message: error && error.message ? error.message : String(error) },
      }, '*');
    }
  });
  postToHost({ type: 'ready' });
  postToHost({ type: 'changed', snapshot: siBridge.getSnapshot() });
}
`;

export function composeDesktopPanelHtml(html: string): string {
  const injection = `<style>${DESKTOP_PANEL_CSS}</style>\n<script type="module">${DESKTOP_BRIDGE_SCRIPT}</script>\n`;
  if (html.includes('</body>')) return html.replace('</body>', `${injection}</body>`);
  return html + injection;
}

export function buildPanelHeaders(html: string): Record<string, string> {
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  const scriptPolicy = scripts
    .map(([, source]) => `'sha256-${createHash('sha256').update(source.replace(/\r\n?/g, '\n')).digest('base64')}'`)
    .join(' ');
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': `default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; script-src ${scriptPolicy}; img-src data: blob:; connect-src 'none'`,
  };
}
