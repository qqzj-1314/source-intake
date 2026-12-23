import { randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, join, parse, relative, resolve } from 'node:path';

// Only the server chooses paths. The panel receives an opaque ticket with a
// successful import or search result, never a general-purpose command runner.
export function createOrcaTargets(launch) {
  const tickets = new Map();
  const active = new Set();

  function issue(root, directory) {
    if (!root || !directory) return null;
    const project = resolve(root);
    const dir = resolve(directory);
    if (project === parse(project).root || relative(project, dirname(dir)) !== 'requirements') return null;
    if (tickets.size >= 512) tickets.delete(tickets.keys().next().value);
    const id = randomUUID();
    tickets.set(id, { project, dir });
    return id;
  }

  async function send(id, prompt) {
    const ticket = tickets.get(id);
    if (!ticket) return { status: 'failed', message: '需求凭据已失效，请在“已有需求”中重新查找。' };
    if (ticket.receipt) return { ...ticket.receipt, duplicate: true };
    if (!prompt.trim() || prompt.includes('\0') || prompt.length > 24000) {
      return { status: 'failed', message: '请提供不含空字符的提示词，最多 24000 个字符。' };
    }
    const { project, dir } = ticket;
    if (active.has(dir)) return { status: 'pending', message: '该需求正在发送，请勿重复点击。' };
    active.add(dir);
    try {
      // Revalidate all path components at use time, including junctions that
      // may have replaced a previously inspected requirement package.
      const root = await realpath(project);
      const current = await realpath(dir);
      const metadata = await lstat(join(dir, 'requirement.json'));
      if (relative(project, root) || relative(join(root, 'requirements', basename(dir)), current)
          || !metadata.isFile() || metadata.isSymbolicLink()) {
        throw new Error('项目或需求目录已变化，请重新核对路径。');
      }
      const launched = await launch({ root, prompt });
      ticket.receipt = { status: 'sent', ...launched };
      return ticket.receipt;
    } catch (error) {
      if (error.uncertain) {
        ticket.receipt = { status: 'unknown', message: error.message };
        return ticket.receipt;
      }
      return { status: 'failed', message: error.code === 'ENOENT'
        ? '找不到项目或需求材料，请重新查找。' : error.message };
    } finally {
      active.delete(dir);
    }
  }
  return { issue, send };
}
