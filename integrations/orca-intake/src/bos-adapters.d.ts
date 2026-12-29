// The shared, read-only MCP/attachment adapters are ESM and have no declarations.
declare module '*plugin/bos-client.mjs' {
  export const BOS_TOOL_NAME: string;
  export const BOS_QUERY_FIELDS: readonly string[];
  export const BOS_MATERIAL_LIMITS: {maxFiles: number; maxFileBytes: number; maxTotalBytes: number};
  export function createBosClient(options: {
    env: {IMEDWAY_GATEWAY_KEY: string; IMEDWAY_BOS_TOKEN: string};
    timeoutMs?: number;
    transportFactory?: (config: {url: URL; headers: Record<string, string>}) => unknown;
    clientFactory?: () => unknown;
  }): {
    query(input: Record<string, string | number>, options: { signal: AbortSignal; projection?: 'personal-inbox' }): Promise<{
      items: Record<string, unknown>[]; total: number; truncated: boolean; truncated_items?: boolean[];
    }>;
    close(): Promise<void>;
    status(): {configured: boolean; connected: boolean};
  };
  export function extractBosMaterials(record: Record<string, unknown>): {
    candidates: {filename: string; url: string}[];
    skipped: {filename: string; code: string}[];
  };
  export function downloadBosMaterial(url: string, options: {fetchImpl: typeof fetch}): Promise<{bytes: Buffer}>;
  export function safeAttachmentFilename(name: string, fallback?: string): string;
}
