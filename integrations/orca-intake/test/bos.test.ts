import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import { BOS_QUERY_FIELDS, BOS_TOOL_NAME } from '../../../plugin/bos-client.mjs';
import { createBos, BosReadError } from '../src/bos.ts';

const credentials = { gateway: 'synthetic-gateway', token: 'synthetic-token' };
const person = '示范用户';
const attachment = 'https://xt.imedway.com/ylxt/FtpFile/demo/file.txt';
const extraFields = ['action', 'umatch', 'vpp', 'distributionUser', 'needtest'];
const listed = (fields = extraFields) => ({
  tools: [{
    name: BOS_TOOL_NAME,
    inputSchema: {
      type: 'object',
      properties: Object.fromEntries([...BOS_QUERY_FIELDS, ...fields].map(k => [k, { type: 'string' }])),
      required: [...BOS_QUERY_FIELDS, ...fields],
    },
  }],
});
const record = (id = 1001, extra = {}) => ({
  需求号: id, 标题: '测试筛选', 描述: '<div>仅供<strong>演示</strong></div>',
  操作时间: '2026-12-18', 医院名称: '测试医院', 发起组: '示例组', 接受人: person, ...extra,
});
const response = (data: unknown[], code = 200) => ({
  content: [{ type: 'text', text: JSON.stringify({ code, msg: 'synthetic-gateway', data }) }],
});
type Request = { name: string; arguments: Record<string, string> };
type Options = { query?: (req: Request) => unknown; init?: () => unknown; tools?: () => unknown; fetch?: typeof fetch };
function mock(data: unknown[], opts: Options = {}) {
  const calls = { init: 0, list: 0, close: 0, queries: [] as Request[], files: [] as string[] };
  const bos = createBos(credentials, {
    transportFactory({ url, headers }) {
      assert.equal(url.protocol, 'https:');
      assert.equal(headers.Authorization, 'Bearer synthetic-gateway');
      assert.equal(headers['X-Gateway-Upstream-BOS-MCP-TOKEN'], 'synthetic-token');
      return {};
    },
    clientFactory: () => ({
      async connect() { calls.init++; return opts.init?.(); },
      async listTools() { calls.list++; return opts.tools ? opts.tools() : listed(); },
      async callTool(req: Request) {
        calls.queries.push(req);
        return opts.query ? opts.query(req) : response(data);
      },
      async close() { calls.close++; },
    }),
    fetch: async (url, init) => {
      calls.files.push(String(url));
      if (opts.fetch) return opts.fetch(url, init);
      assert.equal(init?.method, 'GET');
      assert.equal(init?.credentials, 'omit');
      assert.equal(init?.redirect, 'manual');
      assert.deepEqual(init?.headers, { Accept: '*/*' });
      return new Response('合成数据');
    },
  });
  return { bos, calls };
}

test('A06 不接收空人名、通配符、多接受人、无效日期和隐式全员请求', async () => {
  const { bos, calls } = mock([]);
  for (const name of ['', '  ', '*', '%', '甲，乙', '甲;乙', '甲\n乙']) {
    await assert.rejects(bos.list(name), { code: 'FILTER_REQUIRED' });
  }
  for (const id of ['', '0', '-1', '123abc', '1,2', '9999999999999999']) {
    await assert.rejects(bos.detail(id), { code: 'INVALID_ID' });
  }
  for (const filters of [{date: '2026-02-29'}, {date: '2026-12-01', date2: '2026-11-01'}]) {
    await assert.rejects(bos.list(person, filters), {code: 'INVALID_DATE'});
  }
  await assert.rejects(createBos({gateway: '', token: ''}).list(person), {code: 'NOT_CONFIGURED'});
  assert.equal(calls.init, 0);
  assert.equal(calls.queries.length, 0);
});

test('A06 新网关必填字符串只补空串，名单二次严格匹配，不转发任意参数', async () => {
  const { bos, calls } = mock([], { query: req => response(req.arguments.id
    ? [record()] : [record(), record(1002, {接受人: '示范用户乙'})]) });
  const rows = await bos.list(' ' + person + ' ', {
    date: '2026-12-01', date2: '2026-12-20', query: '筛选',
    ...{body: {}, action: 'write', id: '2000', sgroup: '其他组'},
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].hospital, '测试医院');
  assert.equal(rows[0].group, '示例组');
  assert.equal(rows[0].summary, '');
  assert.equal(rows[0].raw, undefined);
  assert.equal(calls.queries[0].name, BOS_TOOL_NAME);
  const args = calls.queries[0].arguments;
  assert.equal(args.title, '筛选');
  assert.equal(args.tuser, person);
  assert.equal(args.date, '2026-12-01');
  assert.equal(args.date2, '2026-12-21');
  assert.equal(args.datetype, '创建时间');
  assert.equal(args.body, undefined);
  for (const key of ['id', 'sgroup', ...extraFields]) assert.equal(args[key], '');
  const detail = await bos.detail('1001');
  assert.equal(detail.number, '1001');
  assert.equal(detail.summary, '仅供演示');
  assert.equal(detail.raw, record().描述);
  assert.equal(calls.queries[1].arguments.id, '1001');
  assert.equal(calls.queries[1].arguments.tuser, '');
  assert.equal(calls.init, 1);
  await bos.close();
  assert.equal(calls.close, 1);
});

test('A06 个人列表、单号和关联单保留各自状态，异常或缺失状态不影响查单', async () => {
  const longest = '测'.repeat(40);
  const invalid = [undefined, null, 3, ['分配'], { label: '活动' }, '   ', '活动\n', '分\u0000配', '\u202e分配', longest + '试'];
  const data = [
    record(1001, { 状态: '  分配  ', 关联需求: [record(901, { 状态: '活动' }), record(902)] }),
    record(1002, { 状态: longest }),
    ...invalid.map((状态, i) => record(1003 + i, { 状态 })),
  ];
  const { bos, calls } = mock(data, { query: ({ arguments: { id } }) =>
    response(id ? data.filter(r => String(r.需求号) === id) : data) });
  const rows = await bos.list(person);
  assert.equal(calls.queries.length, 1);
  assert.equal(rows.length, data.length);
  const byNumber = new Map(rows.map(r => [r.number, r]));
  assert.equal(byNumber.get('1001')!.bosStatus, '分配');
  assert.equal(byNumber.get('1002')!.bosStatus, longest);
  assert.ok(rows.every(r => !r.linked.length && r.raw === undefined));
  const detail = await bos.detail('1001');
  assert.equal(detail.bosStatus, '分配');
  assert.deepEqual(detail.linked.map(r => r.bosStatus), ['活动', undefined]);
  for (const [i] of invalid.entries()) {
    const id = String(1003 + i);
    assert.equal(byNumber.get(id)!.bosStatus, undefined);
    assert.equal((await bos.detail(id)).bosStatus, undefined);
  }
  await bos.close();
});

test('A06 真实 MCP SDK 内存传输与扩展字段契约，不连接任何网关', async () => {
  const fromPlugin = createRequire(resolve('../../plugin/package.json'));
  const { InMemoryTransport } = fromPlugin('@modelcontextprotocol/sdk/inMemory.js');
  const { Server } = fromPlugin('@modelcontextprotocol/sdk/server/index.js');
  const { ListToolsRequestSchema, CallToolRequestSchema } = fromPlugin('@modelcontextprotocol/sdk/types.js');
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const server = new Server({ name: 'mock-bos', version: '1' }, { capabilities: { tools: {} } });
  const calls: Request[] = [];
  server.setRequestHandler(ListToolsRequestSchema, () => listed());
  server.setRequestHandler(CallToolRequestSchema, ({params}: {params: Request}) => {
    calls.push(params);
    return response([record()]);
  });
  await server.connect(remote);
  const client = createBos(credentials, {transportFactory: () => local});
  try {
    assert.equal((await client.list(person))[0].number, '1001');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].arguments.action, '');
    assert.equal(calls[0].arguments.tuser, person);
  } finally {
    await client.close();
    await server.close();
  }
});

test('A06 上游错号、重复号、无接受人、截断内容不能视作匹配', async () => {
  await assert.rejects(mock([record(1002)]).bos.detail('1001'), { code: 'MALFORMED' });
  await assert.rejects(mock([record(), record()]).bos.detail('1001'), { code: 'MALFORMED' });
  await assert.rejects(mock([record(1001, {接受人: ''})]).bos.list(person), { code: 'MALFORMED' });
  await assert.rejects(mock([record(1001, {描述: 'x'.repeat(20_001)})]).bos.detail('1001'), {code: 'TOO_LARGE'});
  await assert.rejects(mock([record(), record()]).bos.list(person), { code: 'MALFORMED' });
  await assert.rejects(mock([record(1001,{标题:'y'.repeat(20_001)})]).bos.list(person,{date:'2026-12-01',date2:'2026-12-01'}), {code:'LIST_LIMIT'});
});

test('A06 个人列表 68 条不截断，极长描述和附件留到点开详情，单日含结束当天', async () => {
  const data = Array.from({length:68}, (_,i)=>record(100+i));
  data[3] = record(103,{描述:'x'.repeat(22000),附件:[attachment]});
  const {bos,calls}=mock(data);
  const list=await bos.list(person,{date:'2026-12-31',date2:'2026-12-31'});
  assert.equal(list.length,68);
  assert.equal(new Set(list.map(i=>i.number)).size,68);
  assert.equal(calls.queries[0].arguments.date2,'2027-01-01');
  assert.equal(calls.queries.length,1);
  assert.equal(calls.files.length,0);
  assert.ok(list.every(x=>x.raw===undefined&&!x.summary&&!x.attachments.length));
});

test('A06 超出摘要容量时按互斥日期区间拆分，查单不越权、不丢记录，单日过大明确终止',async()=>{
  const data=Array.from({length:501},(_,i)=>record(100+i));
  const {bos,calls}=mock([], {query:({arguments:a})=>response(
    a.date==='2026-12-16'?data.slice(200):a.date2==='2026-12-16'?data.slice(0,200):data)});
  const list=await bos.list(person,{date:'2026-12-15',date2:'2026-12-16',query:'筛选'});
  assert.equal(new Set(list.map(x=>x.number)).size,501);
  assert.deepEqual(calls.queries.map(x=>[x.arguments.date,x.arguments.date2]),[
    ['2026-12-15','2026-12-17'],['2026-12-16','2026-12-17'],['2026-12-15','2026-12-16']]);
  assert.ok(calls.queries.every(x=>x.arguments.tuser===person&&x.arguments.title==='筛选'));
  const blocked=mock(data);
  await assert.rejects(blocked.bos.list(person,{date:'2026-12-31',date2:'2026-12-31'}),{code:'LIST_LIMIT'});
  assert.equal(blocked.calls.queries.length,1);
});

test('A07 空结果、单号无记录、认证和业务错误可区分，日志不带原始上游内容', async () => {
  const { bos } = mock([]);
  assert.deepEqual(await bos.list(person), []);
  await assert.rejects(bos.detail('1001'), { code: 'NOT_FOUND' });
  const denied = mock([], {init: () => { throw new Error('HTTP 401 synthetic-token'); }});
  await assert.rejects(denied.bos.list(person), e => e instanceof BosReadError && e.code === 'AUTH' &&
    !String(e.stack).includes('synthetic-token'));
  assert.equal(denied.calls.init, 1);
  const bad = mock([], {query: () => response([], 500)});
  await assert.rejects(bad.bos.list(person), e => e instanceof BosReadError && e.code === 'BUSINESS' &&
    !String(e.stack).includes('synthetic-gateway'));
  assert.equal(bad.calls.queries.length, 1);
  const incompatible = mock([], {tools: () => ({ tools: [] })});
  await assert.rejects(incompatible.bos.list(person), { code: 'CONTRACT' });
  assert.equal(incompatible.calls.queries.length, 0);
});

test('A07 三个超时阶段能区分，至多重连一次，下一次使用当前接受人', async () => {
  const timeout = () => { throw Object.assign(new Error('synthetic-token'), { code: -32001 }); };
  for (const [phase, opts] of [
    ['initialize', {init: timeout}], ['tools/list', {tools: timeout}], ['tools/call', {query: timeout}],
  ] as const) {
    const { bos, calls } = mock([], opts);
    await assert.rejects(bos.list(person), { code: 'TIMEOUT', stage: phase });
    assert.equal(calls.init, 2);
    assert.equal(calls.close, 2);
  }
  let attempt = 0;
  const { bos, calls } = mock([], {
    query: request => attempt++ === 0 ? timeout() : response([record(1001, {接受人: request.arguments.tuser})]),
  });
  assert.equal((await bos.list(person))[0].acceptor, person);
  assert.equal((await bos.list('另一位'))[0].acceptor, '另一位');
  assert.equal(calls.init, 2);
  assert.deepEqual(calls.queries.map(r => r.arguments.tuser), [person, person, '另一位']);
});

test('A07 已取消时不联网，取消后不再自动重试', async () => {
  const controller = new AbortController();
  const { bos, calls } = mock([], { query() {
    controller.abort();
    throw Error('request was canceled');
  }});
  await assert.rejects(bos.list(person, {}, controller.signal), {code: 'CANCELED'});
  assert.equal(calls.queries.length, 1);
  await assert.rejects(bos.detail('1001', controller.signal), {code: 'CANCELED'});
  assert.equal(calls.queries.length, 1);
});

test('A09 主单与关联单附件同名仍能确认归属，不从描述发起跨单查询', async () => {
  const { bos, calls } = mock([record(1001, {
    描述: '原文 1003<img src="' + attachment + '">',
    附件: [{ 文件名: '相同名称.txt', 链接: attachment }],
    关联需求: [record(1002, {附件: [{文件名:'相同名称.txt', 链接: attachment}]}), {需求号: 1001}],
    关联单号: '1002,1004',
  })]);
  const entry = await bos.detail('1001');
  assert.equal(entry.summary, '原文 1003');
  assert.deepEqual(entry.linked.map(s => s.number), ['1002', '1004']);
  assert.equal(entry.attachments.length, 1);
  const first = entry.attachments[0];
  const second = entry.linked[0].attachments[0];
  assert.equal(first.name, second.name);
  assert.equal(first.sourceNumber, '1001');
  assert.equal(second.sourceNumber, '1002');
  assert.equal(first.state, 'pending');
  assert.equal(first.critical, true);
  assert.notEqual(first.id, second.id);
  assert.ok(!first.id.includes('https'));
  assert.equal(calls.queries.length, 1);
  assert.deepEqual(calls.files, []);
  assert.equal(Buffer.from(await bos.download(first.id)).toString(), '合成数据');
  assert.equal(calls.files.length, 1);
  assert.equal((await bos.detail('1001')).attachments[0].id, first.id);
  const other = mock([]);
  await assert.rejects(other.bos.download(first.id), {code: 'UNKNOWN_FILE'});
  await assert.rejects(bos.download(attachment), {code: 'UNKNOWN_FILE'});
  await bos.close();
  await assert.rejects(bos.download(first.id), {code: 'CANCELED'});
  assert.equal(calls.files.length, 1);
});

test('A09 非可信链接、缺链接、跳转和超限一律不能视为有效附件', async () => {
  const { bos, calls } = mock([record(1001, { 附件: [
    {文件名: '缺失.pdf'}, 'https://example.test/other.txt',
    'http://xt.imedway.com/ylxt/FtpFile/demo.txt', attachment,
  ]})], {fetch: async () => new Response(null, {status: 302, headers: {Location: 'https://example.test'}})});
  const row = await bos.detail('1001');
  assert.equal(row.attachments.filter(f => f.state === 'failed').length, 3);
  for (const f of row.attachments) {
    if (f.state === 'failed') await assert.rejects(bos.download(f.id), {code: 'UNKNOWN_FILE'});
    else await assert.rejects(bos.download(f.id), {code: 'REDIRECT', stage: 'attachment'});
  }
  assert.deepEqual(calls.files, [attachment]);
  const oversized = mock([record(1001, {附件: [attachment]})], {
    fetch: async () => new Response('file', { headers: { 'Content-Length': String(21 * 1024 * 1024) } }),
  });
  const item = await oversized.bos.detail('1001');
  await assert.rejects(oversized.bos.download(item.attachments[0].id), {code: 'FILE_SIZE'});
  assert.equal(oversized.calls.files.length, 1);
});
