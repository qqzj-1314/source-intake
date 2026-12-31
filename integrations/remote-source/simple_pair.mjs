// Developer workstation only. The existing admin module owns key handling and grants.
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRemoteV2Admin} from '../../plugin/remote-v2-admin.mjs';

const identity = ['appId', 'deviceFingerprint', 'hospital', 'campus', 'environment', 'namespace', 'verificationCode'];
function visible(app) {
  return Object.fromEntries(identity.map(key => [key, app[key]]));
}

export async function pairing(request, admin) {
  if (request.action === 'check') return {ok: true};
  if (!['pending', 'pair'].includes(request.action) || !/^[a-f0-9]{64}$/.test(request.policy)) {
    return {error: 'invalid'};
  }
  const state = await admin.overview();
  if (!state.configured) return {error: 'config'};
  const items = state.applications.filter(a => a.status === 'pending' && a.policySha256 === request.policy
    && /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/.test(a.verificationCode));
  if (request.action === 'pending') {
    return {ok: true, items: items.map(a => {
      const route = state.routes.find(r => r.status === 'active' && r.localProfileAvailable &&
        r.hospital === a.hospital && r.campus === a.campus && r.environment === a.environment &&
        r.namespace.toLowerCase() === a.namespace.toLowerCase() && r.policySha256 === a.policySha256);
      return {...visible(a), name: a.standardName || route?.standardName || a.hospital};
    })};
  }
  // The operator has compared the code on both windows and explicitly
  // confirmed this exact application. Never select a replacement automatically.
  const selected = request.item;
  const current = items.find(a => identity.every(k => a[k] === selected?.[k]));
  if (request.matchConfirmed !== true || !current) return {error: 'changed'};
  const name = String(request.name || '').trim();
  if (!name || name.length > 100 || /[\x00-\x1f\x7f]/.test(name)) return {error: 'name'};
  const result = await admin.approveAndProvision({
    appId: current.appId, verificationCode: current.verificationCode, confirmedOnSite: true,
    standardName: name,
  });
  return result.ok && result.profileSaved ? {ok: true} : {error: 'save'};
}

if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8'));
    const admin = createRemoteV2Admin({agentVersion: '2.3.0', timeoutMs: 12000});
    try {
      process.stdout.write(JSON.stringify(await pairing(input, admin)));
    } finally {
      await admin.close();
    }
  } catch (err) {
    // No raw server errors, configuration contents, tokens or keys on stdout.
    const config = ['ADMIN_CONFIG_INVALID','ADMIN_KEY_INVALID','ADMIN_CONFIG_MISSING','ADMIN_AUTH'];
    process.stdout.write(JSON.stringify({error: config.includes(err?.code) ? 'config' : 'unavailable'}));
  }
}
