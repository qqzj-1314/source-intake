import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { launchOrca } from '../orca-launch.mjs';

const BASE_ENV = {
  PATH: 'C:\\fake-bin',
  ORCA_ENVIRONMENT: 'remote',
  ORCA_PAIRING_CODE: 'pair-secret',
  ORCA_TERMINAL_HANDLE: 'caller-handle',
  ORCA_AGENT_SESSION_ID: 'caller-session',
  IMEDWAY_GATEWAY_KEY: 'gateway-secret',
  IMEDWAY_BOS_TOKEN: 'bos-secret',
  BOS_COOKIE: 'cookie-secret',
  KEEP_ME: 'yes',
};

async function prepare(t) {
  const root = await mkdtemp(join(tmpdir(), 'orca-launch-test-'));
  const binDir = await mkdtemp(join(tmpdir(), 'orca-launch-bin-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(binDir, { recursive: true, force: true });
  });
  const exe = join(binDir, 'orca.exe');
  await writeFile(exe, '', { mode: 0o755 });
  return { root, exe };
}

function fakeCli(handler) {
  const calls = [];
  const run = async (file, args, options) => {
    const record = { file, args: [...args], options };
    calls.push(record);
    const reply = await handler(record);
    if (reply && reply.throw) throw reply.throw;
    if (typeof reply === 'string') return { stdout: reply, stderr: '' };
    return { stdout: reply?.stdout ?? '', stderr: reply?.stderr ?? '' };
  };
  return { calls, run };
}

function okJson(result) {
  return JSON.stringify({ id: 'test', ok: true, result });
}

function errJson(code, message = 'raw sensitive message') {
  return JSON.stringify({ id: 'test', ok: false, error: { code, message } });
}

function psEntry(path, selector, overrides = {}) {
  return {
    path,
    hostId: 'local',
    address: { environment: 'local', worktree: selector },
    ...overrides,
  };
}

function showPayload(path, selector, overrides = {}) {
  return {
    worktree: {
      id: selector,
      path,
      hostId: 'local',
      address: { environment: 'local', worktree: selector },
      ...overrides,
    },
  };
}

function launchReceipt({
  kind = 'structured',
  sessionId = 'session-1',
  handle = 'handle-1',
  delivery = 'journaled',
  extraOutcome = {},
} = {}) {
  const outcome = kind === 'structured'
    ? { kind, sessionId, handle, ...extraOutcome }
    : { kind, handle, ...extraOutcome };
  return {
    prompt: { outcome: delivery, delivery: 'submit' },
    outcome,
    receipt: { mode: kind, preferred: kind, reason: 'setting', detail: 'ok' },
  };
}

function execError({ code = 1, killed = false, signal = null, stdout = '', stderr = '' } = {}) {
  return {
    throw: Object.assign(new Error('fake CLI failed'), { code, killed, signal, stdout, stderr }),
  };
}

function defaultOptions(exe, run, overrides = {}) {
  return { orcaPath: exe, env: { ...BASE_ENV }, run, ...overrides };
}

function callsOf(fake, ...prefix) {
  return fake.calls.filter(call => prefix.every((part, index) => call.args[index] === part));
}

function registeredHandler(root, selector, launchResult = null) {
  return ({ args }) => {
    if (args[0] === 'worktree' && args[1] === 'ps') {
      return okJson({ worktrees: [psEntry(root, selector)], truncated: false });
    }
    if (args[0] === 'worktree' && args[1] === 'show') {
      const picked = args[args.indexOf('--worktree') + 1];
      return okJson(showPayload(root, picked));
    }
    if (args[0] === 'agent' && args[1] === 'launch') {
      return launchResult ?? okJson(launchReceipt());
    }
    return undefined;
  };
}

test('launches codex in the exact local worktree with the prompt passed as one verbatim argument', async t => {
  const { root, exe } = await prepare(t);
  const selector = `id:repo1::${root}`;
  const fake = fakeCli(registeredHandler(root, selector));
  const prompt = '  第一行 A&B；\n\t第二行 "引号" $(echo nope) `%PATH%` \'单引号\'\n最后一行  ';
  const result = await launchOrca({ root, prompt }, defaultOptions(exe, fake.run));
  assert.deepEqual(result, {
    session_id: 'session-1',
    worktree: selector,
    mode: 'structured',
    delivery: 'journaled',
    added: false,
  });
  assert.deepEqual(fake.calls[0].args, ['worktree', 'ps', '--environment', 'local', '--json']);
  assert.equal(fake.calls[0].args.includes('--limit'), false);
  assert.deepEqual(fake.calls[1].args, ['worktree', 'show', '--environment', 'local', '--worktree', selector, '--json']);
  const launch = callsOf(fake, 'agent', 'launch');
  assert.equal(launch.length, 1);
  assert.deepEqual(launch[0].args, [
    'agent', 'launch', '--environment', 'local', '--agent', 'codex',
    '--worktree', selector, '--prompt', prompt, '--json',
  ]);
  for (const call of fake.calls) {
    assert.equal(call.file, exe);
    assert.equal(call.options.cwd, tmpdir());
    assert.notEqual(call.options.cwd, root);
    assert.ok(call.options.timeout > 0);
    assert.ok(call.options.maxBuffer > 0);
    assert.equal(call.options.shell, undefined);
    assert.equal(call.options.env.ORCA_ENVIRONMENT, undefined);
    assert.equal(call.options.env.ORCA_PAIRING_CODE, undefined);
    assert.equal(call.options.env.ORCA_TERMINAL_HANDLE, undefined);
    assert.equal(call.options.env.ORCA_AGENT_SESSION_ID, undefined);
    assert.equal(call.options.env.IMEDWAY_GATEWAY_KEY, undefined);
    assert.equal(call.options.env.IMEDWAY_BOS_TOKEN, undefined);
    assert.equal(call.options.env.BOS_COOKIE, undefined);
    assert.equal(call.options.env.KEEP_ME, 'yes');
    assert.equal(call.options.env.PATH, 'C:\\fake-bin');
  }
});

test('returns the terminal handle as session_id for a handed-to-terminal launch', async t => {
  const { root, exe } = await prepare(t);
  const selector = `id:repo2::${root}`;
  const receipt = okJson(launchReceipt({
    kind: 'terminal',
    handle: 'term-handle-9',
    delivery: 'handed-to-terminal',
    extraOutcome: { paneKey: 'tab-1:leaf-1' },
  }));
  const fake = fakeCli(registeredHandler(root, selector, receipt));
  const result = await launchOrca({ root, prompt: '请继续' }, defaultOptions(exe, fake.run));
  assert.deepEqual(result, {
    session_id: 'term-handle-9',
    worktree: selector,
    mode: 'terminal',
    delivery: 'handed-to-terminal',
    added: false,
  });
  assert.equal(callsOf(fake, 'agent', 'launch').length, 1);
});

test('accepts a launch receipt nested under result.launch', async t => {
  const { root, exe } = await prepare(t);
  const selector = `id:repo3::${root}`;
  const receipt = okJson({ launch: launchReceipt({ kind: 'terminal', handle: 'wrap-handle', delivery: 'journaled' }) });
  const fake = fakeCli(registeredHandler(root, selector, receipt));
  const result = await launchOrca({ root, prompt: '请继续' }, defaultOptions(exe, fake.run));
  assert.equal(result.session_id, 'wrap-handle');
  assert.equal(result.mode, 'terminal');
  assert.equal(result.delivery, 'journaled');
});

test('matches only the exact local path and ignores same-name, parent, other-host and other-environment workspaces', async t => {
  const { root, exe } = await prepare(t);
  const entries = [
    psEntry(dirname(root), 'id:parent'),
    psEntry(`${root}-sibling`, 'id:sibling'),
    psEntry(root, 'id:remote-host', { hostId: 'ssh:box' }),
    psEntry(root, 'id:other-env', { address: { environment: 'remote', worktree: 'id:other-env' } }),
    psEntry(`${root}${sep}`, 'id:good'),
  ];
  const fake = fakeCli(({ args }) => {
    if (args[0] === 'worktree' && args[1] === 'ps') return okJson({ worktrees: entries, truncated: false });
    if (args[0] === 'worktree' && args[1] === 'show') {
      const picked = args[args.indexOf('--worktree') + 1];
      return okJson(showPayload(root, picked));
    }
    if (args[0] === 'agent' && args[1] === 'launch') return okJson(launchReceipt());
    return undefined;
  });
  const result = await launchOrca({ root, prompt: '请执行' }, defaultOptions(exe, fake.run));
  assert.equal(result.worktree, 'id:good');
  const show = callsOf(fake, 'worktree', 'show');
  assert.equal(show.length, 1);
  assert.equal(show[0].args[5], 'id:good');
  const launch = callsOf(fake, 'agent', 'launch');
  assert.equal(launch.length, 1);
  assert.equal(launch[0].args[7], 'id:good');
});

test('raises a conflict when multiple local workspaces match the exact path', async t => {
  const { root, exe } = await prepare(t);
  const fake = fakeCli(({ args }) => {
    if (args[0] === 'worktree' && args[1] === 'ps') {
      return okJson({ worktrees: [psEntry(root, 'id:a'), psEntry(root, 'id:b')], truncated: false });
    }
    return undefined;
  });
  await assert.rejects(
    launchOrca({ root, prompt: '请执行' }, defaultOptions(exe, fake.run)),
    error => {
      assert.equal(error.code, 'ORCA_WORKTREE_CONFLICT');
      assert.notEqual(error.uncertain, true);
      return true;
    },
  );
  assert.equal(fake.calls.length, 1);
});

test('escalates ps with --limit when the first page is truncated', async t => {
  const { root, exe } = await prepare(t);
  const selector = `id:repo4::${root}`;
  let psCount = 0;
  const fake = fakeCli(({ args }) => {
    if (args[0] === 'worktree' && args[1] === 'ps') {
      psCount += 1;
      if (!args.includes('--limit')) return okJson({ worktrees: [], truncated: true, totalCount: 6 });
      return okJson({ worktrees: [psEntry(root, selector)], truncated: false });
    }
    if (args[0] === 'worktree' && args[1] === 'show') return okJson(showPayload(root, selector));
    if (args[0] === 'agent' && args[1] === 'launch') return okJson(launchReceipt());
    return undefined;
  });
  const result = await launchOrca({ root, prompt: '请执行' }, defaultOptions(exe, fake.run));
  assert.equal(psCount, 2);
  assert.deepEqual(fake.calls[1].args, ['worktree', 'ps', '--environment', 'local', '--json', '--limit', '10000']);
  assert.equal(result.worktree, selector);
});

test('does not launch on a partial match until uniqueness can be established', async t => {
  const { root, exe } = await prepare(t);
  for (const partial of [true, false]) {
    const fake = fakeCli(({ args }) => {
      assert.deepEqual(args.slice(0, 2), ['worktree', 'ps']);
      const first = psEntry(root, 'id:a');
      if (!args.includes('--limit')) return okJson({ worktrees: [first], truncated: true });
      return okJson({ worktrees: [first, psEntry(root, 'id:b')], truncated: partial });
    });
    await assert.rejects(launchOrca({ root, prompt: 'test' }, defaultOptions(exe, fake.run)),
      { code: partial ? 'ORCA_LIST_INCOMPLETE' : 'ORCA_WORKTREE_CONFLICT' });
    assert.equal(fake.calls.length, 2);
  }
});

test('falls back to worktree list and show when ps omits an inactive Git worktree', async t => {
  const { root, exe } = await prepare(t);
  const entryId = `repo7::${root}`;
  const selector = `id:${entryId}`;
  let listCount = 0;
  const fake = fakeCli(({ args }) => {
    if (args[0] === 'worktree' && args[1] === 'ps') return okJson({ worktrees: [], truncated: false });
    if (args[0] === 'worktree' && args[1] === 'list') {
      listCount += 1;
      if (!args.includes('--limit')) return okJson({ worktrees: [], truncated: true, totalCount: 9 });
      return okJson({ worktrees: [{ id: entryId, path: root, hostId: 'local' }], truncated: false });
    }
    if (args[0] === 'worktree' && args[1] === 'show') return okJson(showPayload(root, selector));
    if (args[0] === 'agent' && args[1] === 'launch') return okJson(launchReceipt());
    return undefined;
  });
  const result = await launchOrca({ root, prompt: '请执行' }, defaultOptions(exe, fake.run));
  assert.equal(listCount, 2);
  assert.deepEqual(fake.calls[1].args, ['worktree', 'list', '--environment', 'local', '--json']);
  assert.deepEqual(fake.calls[2].args, ['worktree', 'list', '--environment', 'local', '--json', '--limit', '10000']);
  assert.deepEqual(fake.calls[3].args, ['worktree', 'show', '--environment', 'local', '--worktree', selector, '--json']);
  assert.equal(result.worktree, selector);
  assert.equal(result.added, false);
});

test('falls back to worktree show by exact path for a folder workspace not enumerated by list', async t => {
  const { root, exe } = await prepare(t);
  const canonical = await realpath(root);
  const fake = fakeCli(({ args }) => {
    if (args[0] === 'worktree' && args[1] === 'ps') return okJson({ worktrees: [], truncated: false });
    if (args[0] === 'worktree' && args[1] === 'list') return okJson({ worktrees: [], truncated: false });
    if (args[0] === 'worktree' && args[1] === 'show') {
      const picked = args[args.indexOf('--worktree') + 1];
      assert.equal(picked, `path:${canonical}`);
      return okJson(showPayload(canonical, 'folder:folder-1'));
    }
    if (args[0] === 'agent' && args[1] === 'launch') return okJson(launchReceipt());
    return undefined;
  });
  const result = await launchOrca({ root, prompt: '请执行' }, defaultOptions(exe, fake.run));
  assert.equal(result.worktree, 'folder:folder-1');
  assert.equal(result.added, false);
  assert.equal(callsOf(fake, 'repo').length, 0);
});

test('registers an unregistered folder, re-verifies it, then launches and reports added', async t => {
  const { root, exe } = await prepare(t);
  const canonical = await realpath(root);
  let psCount = 0;
  const fake = fakeCli(({ args }) => {
    if (args[0] === 'worktree' && args[1] === 'ps') {
      psCount += 1;
      if (psCount === 1) return okJson({ worktrees: [], truncated: false });
      return okJson({ worktrees: [psEntry(canonical, 'folder:new-1')], truncated: false });
    }
    if (args[0] === 'worktree' && args[1] === 'list') return okJson({ worktrees: [], truncated: false });
    if (args[0] === 'worktree' && args[1] === 'show') {
      const picked = args[args.indexOf('--worktree') + 1];
      if (picked === `path:${canonical}`) return execError({ code: 1, stdout: errJson('selector_not_found') });
      if (picked === 'folder:new-1') return okJson(showPayload(canonical, 'folder:new-1'));
    }
    if (args[0] === 'repo' && args[1] === 'add') return okJson({ repo: { id: 'folder-workspace:new' } });
    if (args[0] === 'agent' && args[1] === 'launch') return okJson(launchReceipt());
    return undefined;
  });
  const result = await launchOrca({ root, prompt: '请执行' }, defaultOptions(exe, fake.run));
  assert.deepEqual(result, {
    session_id: 'session-1',
    worktree: 'folder:new-1',
    mode: 'structured',
    delivery: 'journaled',
    added: true,
  });
  assert.equal(psCount, 2);
  const addCalls = callsOf(fake, 'repo', 'add');
  assert.equal(addCalls.length, 1);
  assert.deepEqual(addCalls[0].args, [
    'repo', 'add', '--kind', 'folder', '--environment', 'local', '--path', canonical, '--json',
  ]);
  const phases = fake.calls.map(call => `${call.args[0]} ${call.args[1]}`);
  assert.deepEqual(phases, [
    'worktree ps', 'worktree list', 'worktree show', 'repo add',
    'worktree ps', 'worktree show', 'agent launch',
  ]);
  assert.equal(callsOf(fake, 'agent', 'launch').length, 1);
});

test('registers a Git root with kind git', async t => {
  const { root, exe } = await prepare(t);
  await mkdir(join(root, '.git'));
  const canonical = await realpath(root);
  let psCount = 0;
  const fake = fakeCli(({ args }) => {
    if (args[0] === 'worktree' && args[1] === 'ps') {
      psCount += 1;
      if (psCount === 1) return okJson({ worktrees: [], truncated: false });
      return okJson({ worktrees: [psEntry(canonical, `id:gitrepo::${canonical}`)], truncated: false });
    }
    if (args[0] === 'worktree' && args[1] === 'list') return okJson({ worktrees: [], truncated: false });
    if (args[0] === 'worktree' && args[1] === 'show') {
      const picked = args[args.indexOf('--worktree') + 1];
      if (picked === `path:${canonical}`) return execError({ code: 1, stdout: errJson('selector_not_found') });
      return okJson(showPayload(canonical, picked));
    }
    if (args[0] === 'repo' && args[1] === 'add') return okJson({ repo: { id: 'gitrepo' } });
    if (args[0] === 'agent' && args[1] === 'launch') return okJson(launchReceipt());
    return undefined;
  });
  const result = await launchOrca({ root, prompt: '请执行' }, defaultOptions(exe, fake.run));
  assert.equal(result.added, true);
  const addCall = callsOf(fake, 'repo', 'add')[0];
  assert.equal(addCall.args[addCall.args.indexOf('--kind') + 1], 'git');
  assert.equal(addCall.args[addCall.args.indexOf('--path') + 1], canonical);
});

test('fails without launch or retry when the worktree is still missing after repo add', async t => {
  const { root, exe } = await prepare(t);
  const fake = fakeCli(({ args }) => {
    if (args[0] === 'worktree' && args[1] === 'ps') return okJson({ worktrees: [], truncated: false });
    if (args[0] === 'worktree' && args[1] === 'list') return okJson({ worktrees: [], truncated: false });
    if (args[0] === 'worktree' && args[1] === 'show') return execError({ code: 1, stdout: errJson('selector_not_found') });
    if (args[0] === 'repo' && args[1] === 'add') return okJson({});
    return undefined;
  });
  await assert.rejects(
    launchOrca({ root, prompt: '请执行' }, defaultOptions(exe, fake.run)),
    error => {
      assert.equal(error.code, 'ORCA_WORKTREE_NOT_FOUND');
      assert.notEqual(error.uncertain, true);
      return true;
    },
  );
  assert.equal(callsOf(fake, 'repo', 'add').length, 1);
  assert.equal(callsOf(fake, 'agent', 'launch').length, 0);
  assert.equal(callsOf(fake, 'worktree', 'ps').length, 2);
});

test('reports a repo registration conflict without leaking raw response text', async t => {
  const { root, exe } = await prepare(t);
  const fake = fakeCli(({ args }) => {
    if (args[0] === 'worktree' && args[1] === 'ps') return okJson({ worktrees: [], truncated: false });
    if (args[0] === 'worktree' && args[1] === 'list') return okJson({ worktrees: [], truncated: false });
    if (args[0] === 'worktree' && args[1] === 'show') return execError({ code: 1, stdout: errJson('selector_not_found') });
    if (args[0] === 'repo' && args[1] === 'add') {
      return execError({ code: 1, stdout: errJson('repo_already_exists', 'TOPSECRET-RAW-MESSAGE') });
    }
    return undefined;
  });
  await assert.rejects(
    launchOrca({ root, prompt: '请执行' }, defaultOptions(exe, fake.run)),
    error => {
      assert.equal(error.code, 'ORCA_REPO_CONFLICT');
      assert.match(error.message, /冲突/);
      assert.match(error.message, /repo_already_exists/);
      assert.equal(error.message.includes('TOPSECRET-RAW-MESSAGE'), false);
      assert.notEqual(error.uncertain, true);
      return true;
    },
  );
  assert.equal(callsOf(fake, 'agent', 'launch').length, 0);
});

test('marks launch timeout as uncertain, never retries, and excludes the prompt from the error', async t => {
  const { root, exe } = await prepare(t);
  const selector = `id:repo5::${root}`;
  const fake = fakeCli(registeredHandler(root, selector, execError({
    code: null,
    killed: true,
    signal: 'SIGTERM',
    stderr: 'PROMPT-SECRET-123',
  })));
  const prompt = 'PROMPT-SECRET-123\n请执行';
  await assert.rejects(
    launchOrca({ root, prompt }, defaultOptions(exe, fake.run)),
    error => {
      assert.equal(error.uncertain, true);
      assert.equal(error.message.includes('PROMPT-SECRET-123'), false);
      assert.equal(error.message.includes(root), false);
      return true;
    },
  );
  assert.equal(callsOf(fake, 'agent', 'launch').length, 1);
  assert.equal(fake.calls.at(-1).args[1], 'launch');
});

test('marks maxBuffer overflow on launch as uncertain', async t => {
  const { root, exe } = await prepare(t);
  const selector = `id:repo6::${root}`;
  const fake = fakeCli(registeredHandler(root, selector, execError({
    code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
    killed: true,
    signal: 'SIGKILL',
  })));
  await assert.rejects(
    launchOrca({ root, prompt: '请执行' }, defaultOptions(exe, fake.run)),
    error => {
      assert.equal(error.uncertain, true);
      return true;
    },
  );
  assert.equal(callsOf(fake, 'agent', 'launch').length, 1);
});

test('marks incomplete or unconfirmed launch receipts as uncertain without leaking response text', async t => {
  const { root, exe } = await prepare(t);
  const selector = `id:repo8::${root}`;
  const cases = [
    okJson({ prompt: { outcome: 'journaled' }, outcome: { kind: 'terminal' } }),
    okJson({ prompt: { outcome: 'journaled' }, outcome: { kind: 'structured', handle: 'h' } }),
    okJson({ prompt: { outcome: 'unconfirmed' }, outcome: { kind: 'terminal', handle: 'h' } }),
    okJson({ prompt: { outcome: 'not-delivered' }, outcome: { kind: 'structured', sessionId: 's' }, secret: 'TOPSECRET-RECEIPT' }),
    okJson({ prompt: { outcome: 'journaled' }, outcome: { kind: 'weird', handle: 'h' }, secret: 'TOPSECRET-RECEIPT' }),
    '{"ok":true,"result":{"prompt":{"outcome":"journaled"},"outcome":{"kind":"terminal","handle":"TOPSECRET-RECEIPT"',
    okJson({ prompt: { outcome: 'journaled' } }),
    okJson({ prompt: { outcome: 'journaled' }, outcome: { kind: 'structured', sessionId: '', handle: 'h' } }),
  ];
  for (const stdout of cases) {
    const fake = fakeCli(registeredHandler(root, selector, stdout));
    await assert.rejects(
      launchOrca({ root, prompt: '请执行' }, defaultOptions(exe, fake.run)),
      error => {
        assert.equal(error.uncertain, true, stdout);
        assert.equal(error.message.includes('TOPSECRET-RECEIPT'), false);
        return true;
      },
    );
    assert.equal(callsOf(fake, 'agent', 'launch').length, 1);
  }
});

test('treats a structured launch refusal as definite failure and outcome_unknown as uncertain', async t => {
  const { root, exe } = await prepare(t);
  const selector = `id:repo9::${root}`;
  const refused = fakeCli(registeredHandler(root, selector, execError({
    code: 1,
    stdout: errJson('selector_not_found', 'RAW-SECRET-REFUSAL'),
  })));
  await assert.rejects(
    launchOrca({ root, prompt: '请执行' }, defaultOptions(exe, refused.run)),
    error => {
      assert.equal(error.code, 'ORCA_LAUNCH_FAILED');
      assert.notEqual(error.uncertain, true);
      assert.equal(error.message.includes('RAW-SECRET-REFUSAL'), false);
      assert.match(error.message, /selector_not_found/);
      return true;
    },
  );
  assert.equal(callsOf(refused, 'agent', 'launch').length, 1);

  const unknown = fakeCli(registeredHandler(root, selector, execError({
    code: 1,
    stdout: errJson('start_outcome_unknown', 'RAW-SECRET-UNKNOWN'),
  })));
  await assert.rejects(
    launchOrca({ root, prompt: '请执行' }, defaultOptions(exe, unknown.run)),
    error => {
      assert.equal(error.uncertain, true);
      assert.equal(error.message.includes('RAW-SECRET-UNKNOWN'), false);
      return true;
    },
  );
  assert.equal(callsOf(unknown, 'agent', 'launch').length, 1);

  const garbage = fakeCli(registeredHandler(root, selector, execError({
    code: 1,
    stdout: 'not json at all',
  })));
  await assert.rejects(
    launchOrca({ root, prompt: '请执行' }, defaultOptions(exe, garbage.run)),
    error => {
      assert.equal(error.uncertain, true);
      return true;
    },
  );
  assert.equal(callsOf(garbage, 'agent', 'launch').length, 1);
});

test('does not mark spawn failure before launch as uncertain', async t => {
  const { root, exe } = await prepare(t);
  const selector = `id:repo10::${root}`;
  const fake = fakeCli(registeredHandler(root, selector, execError({ code: 'ENOENT' })));
  await assert.rejects(
    launchOrca({ root, prompt: '请执行' }, defaultOptions(exe, fake.run)),
    error => {
      assert.equal(error.code, 'ORCA_EXEC_FAILED');
      assert.notEqual(error.uncertain, true);
      return true;
    },
  );
  assert.equal(callsOf(fake, 'agent', 'launch').length, 1);
});

test('reports discovery timeout without launching', async t => {
  const { root, exe } = await prepare(t);
  const fake = fakeCli(() => execError({ code: null, killed: true, signal: 'SIGTERM' }));
  await assert.rejects(
    launchOrca({ root, prompt: '请执行' }, defaultOptions(exe, fake.run)),
    error => {
      assert.equal(error.code, 'ORCA_TIMEOUT');
      assert.notEqual(error.uncertain, true);
      return true;
    },
  );
  assert.equal(fake.calls.length, 1);
  assert.equal(callsOf(fake, 'agent', 'launch').length, 0);
});

test('rejects a show response that resolves to a parent directory', async t => {
  const { root, exe } = await prepare(t);
  const fake = fakeCli(({ args }) => {
    if (args[0] === 'worktree' && args[1] === 'ps') {
      return okJson({ worktrees: [psEntry(root, 'id:cand')], truncated: false });
    }
    if (args[0] === 'worktree' && args[1] === 'show') {
      return okJson(showPayload(dirname(root), 'id:cand'));
    }
    return undefined;
  });
  await assert.rejects(
    launchOrca({ root, prompt: '请执行' }, defaultOptions(exe, fake.run)),
    error => {
      assert.equal(error.code, 'ORCA_WORKTREE_MISMATCH');
      assert.notEqual(error.uncertain, true);
      return true;
    },
  );
  assert.equal(callsOf(fake, 'agent', 'launch').length, 0);
});

test('resolves orca.exe from the Windows install location and never from cwd or relative PATH entries', { skip: process.platform !== 'win32' }, async t => {
  const temp = await mkdtemp(join(tmpdir(), 'orca-launch-resolve-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const localAppData = join(temp, 'AppData', 'Local');
  const goodDir = join(localAppData, 'Programs', 'orca', 'resources', 'bin');
  await mkdir(goodDir, { recursive: true });
  const goodExe = join(goodDir, 'orca.exe');
  await writeFile(goodExe, '');
  const rogueDir = join(temp, 'rogue');
  await mkdir(rogueDir, { recursive: true });
  await writeFile(join(rogueDir, 'orca.exe'), '');
  const root = join(temp, 'project');
  await mkdir(root);
  const selector = `id:good::${root}`;
  const fake = fakeCli(registeredHandler(root, selector));
  const env = {
    LOCALAPPDATA: localAppData,
    Path: `${rogueDir};.;relative-dir`,
    ORCA_ENVIRONMENT: 'remote',
    ORCA_PAIRING_CODE: 'pair',
    ORCA_TERMINAL_HANDLE: 'caller-handle',
    ORCA_AGENT_SESSION_ID: 'caller-session',
    IMEDWAY_GATEWAY_KEY: 'gateway',
    IMEDWAY_BOS_TOKEN: 'bos',
    BOS_COOKIE: 'cookie',
    KEEP_ME: 'yes',
  };
  const result = await launchOrca({ root, prompt: '请执行' }, {
    env,
    run: fake.run,
    platform: 'win32',
  });
  assert.equal(result.session_id, 'session-1');
  for (const call of fake.calls) {
    assert.equal(call.file, goodExe);
    assert.equal(call.options.cwd, tmpdir());
    assert.notEqual(call.options.cwd, root);
    assert.equal(call.options.env.ORCA_ENVIRONMENT, undefined);
    assert.equal(call.options.env.ORCA_PAIRING_CODE, undefined);
    assert.equal(call.options.env.ORCA_TERMINAL_HANDLE, undefined);
    assert.equal(call.options.env.ORCA_AGENT_SESSION_ID, undefined);
    assert.equal(call.options.env.IMEDWAY_GATEWAY_KEY, undefined);
    assert.equal(call.options.env.IMEDWAY_BOS_TOKEN, undefined);
    assert.equal(call.options.env.BOS_COOKIE, undefined);
    assert.equal(call.options.env.KEEP_ME, 'yes');
    assert.equal(call.options.env.Path, `${rogueDir};.;relative-dir`);
  }

  const onlyRelative = fakeCli(() => undefined);
  await assert.rejects(
    launchOrca({ root, prompt: '请执行' }, {
      env: { Path: '.' },
      cwd: rogueDir,
      run: onlyRelative.run,
      platform: 'win32',
    }),
    error => {
      assert.equal(error.code, 'ORCA_NOT_FOUND');
      assert.notEqual(error.uncertain, true);
      return true;
    },
  );
  assert.equal(onlyRelative.calls.length, 0);
});

test('falls back to absolute PATH entries for orca.exe', { skip: process.platform !== 'win32' }, async t => {
  const temp = await mkdtemp(join(tmpdir(), 'orca-launch-path-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const binDir = join(temp, 'bin');
  await mkdir(binDir, { recursive: true });
  const exe = join(binDir, 'orca.exe');
  await writeFile(exe, '');
  const root = join(temp, 'project');
  await mkdir(root);
  const selector = `id:path::${root}`;
  const fake = fakeCli(registeredHandler(root, selector));
  const result = await launchOrca({ root, prompt: '请执行' }, {
    env: { Path: binDir },
    run: fake.run,
    platform: 'win32',
  });
  assert.equal(result.worktree, selector);
  assert.equal(fake.calls.every(call => call.file === exe), true);
});

test('rejects missing executable, invalid prompt and invalid root before running the CLI', async t => {
  const { root, exe } = await prepare(t);
  const fake = fakeCli(() => undefined);
  await assert.rejects(
    launchOrca({ root, prompt: '请执行' }, {
      ...defaultOptions(exe, fake.run),
      orcaPath: join(root, 'missing-orca.exe'),
    }),
    error => {
      assert.equal(error.code, 'ORCA_NOT_FOUND');
      assert.notEqual(error.uncertain, true);
      return true;
    },
  );
  await assert.rejects(
    launchOrca({ root, prompt: '   ' }, defaultOptions(exe, fake.run)),
    error => {
      assert.equal(error.code, 'EINVAL');
      return true;
    },
  );
  await assert.rejects(
    launchOrca({ root, prompt: '请\0执行' }, defaultOptions(exe, fake.run)),
    error => {
      assert.equal(error.code, 'EINVAL');
      return true;
    },
  );
  await assert.rejects(
    launchOrca({ root: 'relative\\project', prompt: '请执行' }, defaultOptions(exe, fake.run)),
    error => {
      assert.equal(error.code, 'EINVAL');
      return true;
    },
  );
  await assert.rejects(
    launchOrca({ root: join(root, 'does-not-exist'), prompt: '请执行' }, defaultOptions(exe, fake.run)),
    error => {
      assert.equal(error.code, 'ENOENT');
      return true;
    },
  );
  const fileRoot = join(root, 'file.txt');
  await writeFile(fileRoot, 'x');
  await assert.rejects(
    launchOrca({ root: fileRoot, prompt: '请执行' }, defaultOptions(exe, fake.run)),
    error => {
      assert.equal(error.code, 'ENOTDIR');
      return true;
    },
  );
  assert.equal(fake.calls.length, 0);
});
