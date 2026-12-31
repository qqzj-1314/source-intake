import type { RemoteContext } from '../prepare-types';

export type Profile = {
  routeId: string; baseUrl: string; requesterToken: string; routeKey: Buffer;
};
export type BindingRow = {root: string; routeId: string; updatedAt: number};
export type Route = {
  routeId: string; hospital: string; standardName: string; campus?: string; environment: string;
  namespace: string; policySha256: string; status?: string; disabled?: boolean; online: boolean;
  devices: {deviceId: string; online: boolean; disabled?: boolean}[];
  error?: boolean; code?: string; configured?: boolean;
};
export type TaskStatus = {
  routeId: string; deviceId: string; taskId: string; expiresAt: number; namespace?: string;
  status: string; hasResult: boolean; resultSha256?: string | null;
};
type TaskQuery = {routeId: string; taskId: string; signal?: AbortSignal};
export type Verified = {
  context: RemoteContext; ok: boolean; errorCode?: string;
  files: {name: string; filename: string; size: number; sha256: string; plain: Buffer}[];
};
export type Managed = {
  readCaseBinding?(): Promise<{root:string;routeId:string;signature:string}>;
  beforeSubmit(context: RemoteContext, route: Route): Promise<void>;
  loadContext(input: TaskQuery): Promise<RemoteContext | null>;
  persistVerified(result: Verified): Promise<void>;
  validateTarget(context: RemoteContext, route: Route): Promise<void>;
  validateStatus?(status: TaskStatus): Promise<void>;
  beforeAck?(): Promise<void>;
};
export type Client = {
  status(input: {routeId: string; signal?: AbortSignal}): Promise<Route>;
  status(input: {signal?: AbortSignal}): Promise<{configured: boolean; routes: Route[]; error?: boolean}>;
  submitTask(input: {routeId: string; deviceId: string; patterns: string[]; projectRoot: string; signal?: AbortSignal}):
    Promise<{routeId: string; deviceId: string; taskId: string; expiresAt: number}>;
  waitTask(input: TaskQuery & {waitMs: number}): Promise<{done: boolean; confirmed?: boolean; status: string}>;
  getTaskStatus(input: TaskQuery): Promise<TaskStatus>;
  close(): Promise<void>;
};
export function createRemoteV2Client(options: {
  configDir: string; fetchImpl?: typeof fetch; timeoutMs?: number; now?: () => number;
  profileSnapshot: Profile[]; managed?: Managed;
}): Client;
export function defaultRemoteV2Dir(): string;
export function canonicalBindingRoot(root: string): string;
export function loadProjectBindings(options: {configDir: string}): Promise<Record<string, BindingRow>>;
export function loadRouteProfiles(options: {configDir: string}): Promise<Profile[]>;
export function setProjectRouteBinding(options: {
  root: string; routeId: string; configDir: string; onlyIfUnbound: true; beforeBind: () => Promise<void>;
}): Promise<BindingRow>;
export function deriveV2Key(routeKey: Buffer, purpose: 'req' | 'res'): Buffer;
export function openV2(cipherBytes: Buffer, key: Buffer, aad: string): Buffer;
export function sealV2(key: Buffer, aad: string, plain: Buffer): Buffer;
