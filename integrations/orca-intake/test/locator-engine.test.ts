import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { locate, safeFile, searchSources } from '../src/locator-engine.ts';
import type { LocateInput, LocateQuery, LocatorSource, Menu } from '../src/locator-types.ts';

const site = {hospital: '合成医院', campus: '东院区', version: '9.2'};
const file = 'dhcem.consultstatis.csp';
const title = '会诊统计';
const page = '<title>' + title + '</title>';
function source(file: string, text = '', extra: Partial<LocatorSource> = {}): LocatorSource {
  return { file, text, bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex'), ...extra };
}
function inputs(sources: LocatorSource[], query: Partial<LocateQuery> = {}, menus: Menu[] = []): LocateInput {
  return {
    site, sources, menus,
    query: {query: title, entry:'', menuId:'', permission:'医生', params:'', extras:[], excluded:[], ...query},
  };
}
function menu(id: string, params: string, extra: Partial<Menu> = {}): Menu {
  return { ...site, id, name:title, file, params, permission:'医生', path:'医生站/会诊/' + id,
    script:'', enabled:true, aliases:['会诊工作量统计'], ...extra };
}
const menus = [menu('58119', '"&Model=2"'), menu('58467', '&Model=1'), menu('63574',''),
  menu('58117', '', {name:'会诊明细统计', file:'dhcem.consultstatistic.csp', aliases:[]})];
const samples = [source(file, page),source('dhcem.consultstatistic.csp','<title>会诊明细统计</title>')];
const fetchSet = (input: LocateInput) => locate(input).files.filter(f => f.purpose === 'fetch').map(f => f.file);

test('A17 同名同 CSP 异参数仍是三个入口，手选、参数、路径、别名与明细页不混淆', () => {
  const ambiguous = locate(inputs(samples, {}, menus));
  assert.equal(ambiguous.candidates.length, 3);
  assert.equal(ambiguous.entry, '');
  assert.equal(ambiguous.complete, false);
  assert.deepEqual(ambiguous.files, []);
  assert.equal(locate(inputs(samples,{entry:file},menus)).entry, '');
  assert.equal(locate(inputs(samples,{params:'Model=2'},menus)).selected, '58119');
  assert.equal(locate(inputs(samples,{query:'会诊工作量统计', params:'Model=1'},menus)).selected, '58467');
  assert.equal(locate(inputs(samples,{menuId:'63574'},menus)).selected, '63574');
  assert.equal(locate(inputs(samples,{menuId:'58119',params:'Model=1'},menus)).entry, '');
  assert.equal(locate(inputs(samples,{query:'会诊明细统计增加筛选'},menus)).selected, '58117');
  assert.equal(locate(inputs(samples,{query:'医生站/会诊/58467'},menus)).selected, '58467');
  const chosen = locate(inputs(samples,{menuId:'58119'},menus));
  assert.equal(chosen.entry, file);
  assert.ok(chosen.complete);
  assert.equal(chosen.regression.length, 2);
  assert.ok(chosen.regression.some(s => s.includes('Model=1')));
});

test('A17 URL 查询串与独立参数保留原值，转义分隔符不拆项，脚本与动态跳转分别识别', () => {
  const x = menu('X', '"&ids=1\\|2"', {file:file+'?Model=2',script:'scripts/consult.js'});
  const q = inputs([...samples, source('scripts/consult.js','// alias')], {params:'Model=2&ids=1|2'}, [x]);
  const valid = locate(q);
  assert.equal(valid.complete,true);
  assert.equal(valid.candidates[0].menu?.params, '"&ids=1\\|2"');
  assert.equal(valid.candidates[0].menu?.file, file+'?Model=2');
  assert.deepEqual(fetchSet(q),[file,'scripts/consult.js']);
  assert.ok(valid.links.some(ref=>ref.to==='scripts/consult.js' && ref.reference.includes('X')));
  const unknown = locate(inputs(samples, {}, [menu('Y','',{script:'openPage(dynamicId)'})]));
  assert.equal(unknown.complete,false);
  assert.match(unknown.issues.join(' '),/动态/);
});

test('A17 停用、不同权限、院区、医院或版本均不能通过标题或文件绕过', () => {
  const distinctTargets = [menu('01',''), menu('02','',{file:'template.raq'})];
  assert.equal(locate(inputs(samples,{},distinctTargets)).entry,'');
  assert.equal(locate(inputs(samples,{menuId:'01'},distinctTargets)).entry,file);
  for (const override of [{enabled:false}, {permission:'护理'}, {campus:'西院区'}, {hospital:'其他医院'}, {version:'9.1'}]) {
    const forbidden = menu('机密菜单号', '禁止返回的参数', override);
    for (const query of [{}, {entry:file}, {menuId:forbidden.id}]) {
      const result = locate(inputs(samples,query,[forbidden]));
      assert.equal(result.complete,false);
      assert.equal(result.entry,'');
      assert.equal(result.firstRound,false);
      assert.doesNotMatch(JSON.stringify(result),/机密菜单号|禁止返回的参数|其他医院|西院区/);
    }
  }
  assert.equal(locate(inputs(samples,{permission:''},menus)).entry,'');
  assert.equal(locate(inputs(samples,{menuId:'58119', entry:'other.csp'},menus)).entry,'');
});

test('A18 链路、引用行、共享导出和反向使用者，引用者只读且不递归扩大范围', () => {
  const sources = [
    source(file, page + '\n<script src="scripts/consult.js?v=2"></script>'),
    source('scripts/consult.js', '// 开始\n\ntkMakeServerCall("web.Consult", "Query");\nwindow.open("Xls.csp")'),
    source('web.Consult.cls','Class web.Consult Extends %RegisteredObject {}'),
    source('scripts/Xls.csp','#(##class(web.Consult).Export())#'),
    source('other.csp','<title>其他入口</title>\n\n\n#(##class(web.Consult).Show())#'),
    source('outer.csp','window.open("other.csp")'),
  ];
  const q = inputs(sources);
  const result = locate(q);
  assert.ok(result.complete);
  assert.deepEqual(fetchSet(q), [file,'scripts/consult.js','web.Consult.cls','scripts/Xls.csp']);
  assert.equal(result.links.find(l => l.to === 'scripts/consult.js')?.line, 2);
  assert.equal(result.links.find(l => l.from === 'scripts/consult.js' && l.to === 'web.Consult.cls')?.line,3);
  assert.equal(result.files.find(f => f.file === 'other.csp')?.purpose,'reference');
  assert.match(result.regression.join(' '),/other\.csp 第 4 行/);
  assert.ok(!result.files.some(f => f.file === 'outer.csp'));
  assert.deepEqual(searchSources(sources,'##class(web.Consult).Show()'),[{
    file:'other.csp',line:4,excerpt:'#(##class(web.Consult).Show())#',sha256:sources[4].sha256,
  }]);
  assert.deepEqual(searchSources(sources,'[A-Z]*'),[]);
  assert.deepEqual(searchSources([...sources,source('../outside.js','hit'),source('bad.js','hit',{unknownEncoding:true})],'hit'),[]);
  assert.equal(searchSources([source('a.js','hit\n'.repeat(1000))],'hit').length,100);
});

test('A18 同名异目录无静默消歧，无权扩大对排除项的访问范围', () => {
  const sources = [source(file, page + '\n<script src="app.js"></script>'),source('A/app.js'),source('B/app.js')];
  const result = locate(inputs(sources));
  assert.equal(result.complete,false);
  assert.deepEqual(fetchSet(inputs(sources)),[file]);
  assert.match(result.issues.join(' '),/同名/);
  assert.equal(locate(inputs(sources,{entry:'app.js'})).entry,'');
  assert.equal(locate(inputs(sources,{query:'app.js'})).entry,'');
  assert.equal(locate(inputs(sources,{entry:'A/app.js'})).entry,'A/app.js');
  assert.equal(locate(inputs(sources,{query:'不要改会诊统计页面'})).entry,'');
  const collision = locate(inputs([source('Foo.js'),source('FOO.js')],{entry:'foo.js'}));
  assert.equal(collision.entry,'');
});

test('A19 动态、宏、例程、截断、未知编码均需说明，绝不把外壳标为齐备', () => {
  for (const [sourceLine, issue] of [
    ['tkMakeServerCall(variable, "List")',/动态/],
    ['tkMakeServerCall("web.X" + suffix, "List")',/动态/],
    ['#(##class({var}).Query())#',/动态/],
    ['#server(web.X::Query())#',/服务端/],
    ['window.open(prefix + "report.csp")',/动态/],
    ['window.open(path)',/动态/],
    ['#include test',/宏|INC/],
    ['write $$$macro()',/宏/],
    ['do method^Routine',/MAC/],
    ['window.open("report.raq")',/报表/],
    ['<script src="other.mac">',/资源/],
    ['<link href="other.inc">',/资源/],
    ['<script src="../x.js">',/越界/],
    ['<script src="https://example.invalid/x.js">',/越界/],
  ] as const) {
    const q = inputs([source(file,page+'\n'+sourceLine)]);
    const bad = locate(q);
    assert.equal(bad.complete,false,sourceLine);
    assert.match(bad.issues.join(' '),issue);
    assert.deepEqual(fetchSet(q),[file]);
  }
  for (const flag of [{truncated:true},{unknownEncoding:true}]) {
    const limited = locate(inputs([source(file,page,flag)],{entry:file}));
    assert.equal(limited.complete,false);
    assert.match(limited.issues.join(' '),/截断|编码/);
  }
  const template = inputs(samples,{},[menu('RT','&reportName=DEMO.raq')]);
  assert.equal(locate(template).complete,false);
  assert.match(locate(template).issues.join(' '),/模板/);
  assert.deepEqual(fetchSet(template),[file]);
});

test('A19 精确取码名称仅限支持的相对路径、类名和安全段', () => {
  for (const value of ['demo.js','scripts/medical/view-1.js','web.Foo.cls','web.Person.Helper.cls',
    '项目/页面.csp','draft_ver.1/css/site.css','NAME.JS']) assert.ok(safeFile(value),value);
  for (const value of ['', '/', '...', '../demo.js','a/../b.css','x\\.js','x//b.js','dir/abc.cls',
    'ab/**.js','dir/*', 'a.js?', 'report.raq', '/root.js', '\\\\n\\a.js','c:/temp/a.js', 'a.js#x', 'a.js\n',
    ' bad.js', 'windows /test.js', 'x/%2e%2e/y.js','.source-intake/a.js','COM1.js','Lpt2.csp','CON.cls',
    'a/AUX/b.js','a/NUL.t.js','a/./y.js','n.js:b','node_modules/demo.js','a/secrets/demo.js','credentials/a.csp',
    'x'.repeat(240)+'.js','a'.repeat(225)+'/'+ 'b'.repeat(177)+'.js'])
    assert.equal(safeFile(value),false,value);
});

test('A19 独立、行末和跨行的 JS/CSP 注释不扩充取码范围，正文提及只能提示', () => {
  const comments = [
    '// "OutOfScope.js"',
    '// tkMakeServerCall("web.OutOfScope", "List")',
    '/* 其他入口',
    'window.open("OutOfScope.csp")',
    '*/',
    '<!-- <script src="OutOfScope.js"></script> -->',
    '<!--',
    '##class(web.OutOfScope).Read()',
    '-->',
    'const a = 1; // window.open("OutOfScope.csp")',
  ].join('\n');
  const q = inputs([source(file,page+'\n'+comments+'\n<script src="real.js"></script>'),source('real.js',comments)]);
  assert.deepEqual(fetchSet(q),[file,'real.js']);
  assert.equal(locate(q).complete,true);
  for (const example of [
    'const help = "OutOfScope.js";', '<p>请查看 OutOfScope.js</p>',
    'const help = "tkMakeServerCall(\'web.OutOfScope\', \'Query\')";',
    'const help = "window.open(\'OutOfScope.csp\')";',
  ]) {
    const onlyText=inputs([source(file,page+'\n'+example)]);
    assert.deepEqual(fetchSet(onlyText),[file]);
    assert.equal(locate(onlyText).complete,false);
    assert.match(locate(onlyText).issues.join(' '),/字符串|文字|正文/);
  }
});

test('A19 子目录内的类只参与精确搜索和人工核对，不会借用摘要或改写院端类名', () => {
  const local = source('backend/web/Example.cls', 'Class web.Example Extends %RegisteredObject {}');
  const items = [source(file, page + '\n#(##class(web.Example).Run())#'), local];
  assert.equal(searchSources(items,'Class web.Example')[0].file, local.file);
  assert.equal(safeFile(local.file),false);
  const q = inputs(items);
  const result = locate(q);
  assert.equal(result.complete,false);
  assert.match(result.issues.join(' '), /本地子目录/);
  assert.deepEqual(fetchSet(q),[file,'web.Example.cls']);
  assert.equal(result.files[1].sha256,undefined);
  assert.equal(locate(inputs(items,{entry:local.file})).entry,'');
  assert.equal(locate(inputs([source('scripts/'+file)],{},[menu('01','')])).entry,'');
});

test('A19 大清单、循环和超深依赖均有明确上界', () => {
  const many = Array.from({length:100},(_,i) =>'window.open("entry'+i+'.csp");').join('\n');
  const oversized = locate(inputs([source(file, page + '\n' + many)]));
  assert.equal(oversized.complete,false);
  assert.ok(oversized.files.length <= 40 && oversized.links.length <= 160);
  assert.match(oversized.issues.join(' '),/40|80/);
  const deep = [source(file, page+'\nwindow.open("page0.csp")'),
    ...Array.from({length:8},(_,i) => source('page'+i+'.csp','window.open("page'+(i+1)+'.csp")'))];
  assert.equal(locate(inputs(deep)).complete,false);
  const loop = inputs([source(file,page+'\nwindow.open("page.csp")'),source('page.csp','window.open("'+file+'")')]);
  assert.equal(locate(loop).complete,true);
  assert.deepEqual(fetchSet(loop),[file,'page.csp']);
});

test('A20 来自精确指定和明确菜单的首轮清单；新依赖必须补取，不修改旧结果', () => {
  assert.equal(locate(inputs([])).entry,'');
  const known = locate(inputs([],{entry:file}));
  assert.ok(known.firstRound && !known.complete);
  assert.deepEqual(known.files.map(x=>x.file),[file]);
  assert.deepEqual(known.issues,[]);
  const typed = inputs([],{menuId:'600'},[menu('600','Model=1',{script:'scripts/demo.js'})]);
  assert.equal(locate(typed).firstRound,true);
  assert.deepEqual(fetchSet(typed),[file,'scripts/demo.js']);
  const second = inputs([source(file,page+'\n<script src="scripts/demo.js"></script>')],{entry:file});
  const missing = locate(second);
  assert.ok(!missing.firstRound && !missing.complete);
  assert.deepEqual(missing.files.filter(f=>!f.sha256).map(f=>f.file),['scripts/demo.js']);
  assert.match(missing.issues.join(' '),/缺件/);
  second.sources.push(source('scripts/demo.js','// 新增脚本'));
  assert.equal(locate(second).complete,true);
  assert.ok(!missing.complete);
  assert.equal(known.files.length,1);
});

test('A20 追加和排除逐个生效，必需依赖排除后不能宣称齐备', () => {
  const sources = [source(file,page+'\n<script src="a.js"></script>'),source('a.js'),source('extra.css'),source('other.js')];
  const q = inputs(sources,{entry:file,extras:['extra.css','other.js','extra.css'],excluded:['other.js']});
  const result = locate(q);
  assert.ok(result.complete);
  assert.deepEqual(fetchSet(q),[file,'extra.css','a.js']);
  assert.equal(result.files.find(item=>item.file==='other.js')?.purpose,'excluded');
  q.query.excluded.push('a.js');
  assert.equal(locate(q).complete,false);
  assert.deepEqual(fetchSet(q),[file,'extra.css']);
  q.query.extras.push('../bad.js');
  assert.equal(locate(q).files.some(f=>f.file.includes('..')),false);
});
