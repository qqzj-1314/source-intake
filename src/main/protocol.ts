import { createHash } from 'node:crypto';

export const PANEL_SCHEME = 'si-panel';
export const PANEL_URL = 'si-panel://panel/panel.html';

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
