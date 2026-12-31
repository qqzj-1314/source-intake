import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

const source = new URL('../setup/install.mjs', import.meta.url)
const read = file => readFileSync(file, 'utf8')
const write = (path, bytes) => {
  mkdirSync(dirname(path), {recursive:true})
  writeFileSync(path, bytes)
}
const doc = path => JSON.parse(read(path).replace(/^\uFEFF/, ''))
const backups = dir => readdirSync(dir).filter(f => f.endsWith('.bak'))
const reg = file => doc(file).mcpServers.source_intake
function fixture(t) {
  const base = mkdtempSync(join(realpathSync.native(tmpdir()), 'source-intake-setup-'))
  t.after(() => rmSync(base, {recursive:true, force:true, maxRetries:3}))
  const root = join(base,'通用 包 & #')
  const home = join(base,'测试 账号')
  const qoder = join(home,'.qoder'), workbuddy = join(home,'.workbuddy')
  const q = join(qoder,'settings.json'), w = join(workbuddy,'.mcp.json')
  const skill = join('skills','source-intake','SKILL.md')
  const bundled = join(root,'skill','source-intake')
  const installer = join(root,'install.mjs')
  mkdirSync(home)
  write(join(root,'mcp.mjs'), 'throw Error("setup must not run MCP")')
  write(join(bundled,'SKILL.md'),'# Skill v1')
  write(join(bundled,'scripts','import.py'),'# sample')
  copyFileSync(source, installer)
  function run(client,...args) {
    const proc = spawnSync(process.execPath,[installer,'--home',home,'--client',client,...args],
      {cwd:base,encoding:'utf8',timeout:10000,env:{...process.env,QODER_CONFIG_DIR:join(base,'ignored')}})
    assert.ifError(proc.error)
    return {code:proc.status,text:proc.stdout,log:proc.stderr}
  }
  return {root,home,qoder,workbuddy,q,w,skill,bundled,run}
}

test('只导出本机绝对路径 JSON，非法参数拒绝，均不写入客户端',t=>{
  const {run,root,home} = fixture(t)
  const result = run('all','--export-only')
  assert.equal(result.code,0)
  assert.deepEqual(JSON.parse(result.text),{mcpServers:{
    source_intake:{command:process.execPath,args:[join(root,'mcp.mjs')]}}})
  assert.match(result.log,/WorkBuddy/)
  assert.match(result.log,/Qoder/)
  assert.equal(run('all','--uninstall','--export-only').code,1)
  assert.equal(run('other').code,1)
  assert.equal(run('qoder','--home','relative').code,1)
  assert.deepEqual(readdirSync(home),[])
})

test('双端安装保留原配置原字节、备份和 Skill，重复安装无变化，卸载还原',t=>{
  const {run,q,w,qoder,workbuddy,root,skill} = fixture(t)
  const raw = '\uFEFF{\r\n "other":90071992547409931,\r\n "mcpServers": { "alpha":{"args":["🦊", "},\\\"{"]}, "beta": {} }, "hint":"do-not-print"}\r\n'
  const work = '{"mcpServers":{"service":{"type":"http","url":"https://example.invalid/"}}}\n'
  write(q,raw)
  write(w,work)
  const first = run('all')
  assert.equal(first.code,0,first.log)
  assert.equal(first.text,'')
  assert.doesNotMatch(first.log,/do-not-print/)
  assert.ok(read(q).includes('90071992547409931'))
  const files = new Map([[q,read(q)],[w,read(w)]])
  for (const dir of [qoder,workbuddy]) {
    assert.equal(read(join(dir,skill)),'# Skill v1')
    assert.equal(read(join(dirname(join(dir,skill)),'scripts','import.py')),'# sample')
    assert.equal(backups(dir).length,1)
    assert.equal(read(join(dir,backups(dir)[0])),dir === qoder ? raw : work)
  }
  assert.equal(run('all').code,0)
  for (const [file,value] of files) {
    assert.equal(read(file),value)
    assert.deepEqual(reg(file),{command:process.execPath,args:[join(root,'mcp.mjs')]})
    assert.equal(backups(dirname(file)).length,1)
  }
  assert.equal(run('all','--uninstall').code,0)
  assert.equal(read(q),raw)
  assert.equal(read(w),work)
  for (const dir of [qoder,workbuddy]) assert.equal(existsSync(join(dir,'skills','source-intake')),false)
  assert.equal(run('all','--uninstall').code,0)
})

test('Qoder 新版从空目录安装，兼顾已有 IDE 配置；保留客户后来新增的其他条目',t=>{
  const {run,q,qoder} = fixture(t)
  const ide = join(qoder,'mcp.json')
  const raw = '{ "mcpServers" : { } }\n'
  write(ide,raw)
  const result = run('qoder')
  assert.equal(result.code,0,result.log)
  assert.ok(reg(q))
  assert.deepEqual(reg(ide),reg(q))
  const changed = doc(q)
  changed.mcpServers.other = {command:'other'}
  changed.dark = true
  write(q,JSON.stringify(changed,null,2))
  assert.equal(run('qoder','--uninstall').code,0)
  assert.equal(read(ide),raw)
  assert.deepEqual(doc(q),{mcpServers:{other:{command:'other'}},dark:true})
})

test('Qoder 缺少 mcpServers 时精确合并并还原，Skill 可升级，用户编辑后卸载保留',t=>{
  const {run,q,qoder,bundled,skill} = fixture(t)
  const raw = '{  "preferences":{"a": [1, 2]}, "theme":"xyz"  }\n'
  write(q,raw)
  assert.equal(run('qoder').code,0)
  write(join(bundled,'SKILL.md'),'new')
  assert.equal(run('qoder').code,0)
  assert.equal(read(join(qoder,skill)),'new')
  write(join(qoder,skill),'local')
  assert.equal(run('qoder','--uninstall').code,0)
  assert.equal(read(join(qoder,skill)),'local')
  assert.equal(read(q),raw)
})

test('空用户目录直接安装两个客户端并可移除本次创建的配置',t=>{
  const {run,w,q,workbuddy,qoder,skill}=fixture(t)
  const missing = run('all')
  assert.equal(missing.code,0)
  assert.equal(missing.text,'')
  assert.ok(reg(w))
  assert.deepEqual(reg(q),reg(w))
  for(const dir of [workbuddy,qoder])assert.equal(read(join(dir,skill)),'# Skill v1')
  assert.equal(run('all','--uninstall').code,0)
  assert.ok(!existsSync(w) && !existsSync(q))
})

test('WorkBuddy 配置文件不明确时只提供手动 MCP，识别已存在的旧版文件',t=>{
  const {run,w,workbuddy} = fixture(t)
  const old = join(workbuddy,'mcp.json')
  write(w,'{"mcpServers":{}}')
  write(old,'{"mcpServers":{}}')
  const ambiguous = run('workbuddy')
  assert.ok(JSON.parse(ambiguous.text).mcpServers.source_intake)
  assert.equal(reg(w),undefined)
  assert.equal(reg(old),undefined)
  rmSync(w)
  assert.equal(run('workbuddy').code,0)
  assert.ok(reg(old))
  assert.equal(run('workbuddy','--uninstall').code,0)
  assert.equal(read(old),'{"mcpServers":{}}')
})

test('错误格式、重复键和同名非托管条目均不覆盖，不输出用户配置',t=>{
  const {run,q,qoder,skill} = fixture(t)
  const manual = run('qoder','--export-only').text
  for (const raw of ['{bad secret}','[]','{"mcpServers":null}','{"mcpServers":[]}',
    '{"mcpServers":{},"mcp\\u0053ervers":{}}','{"mcpServers":{"x":{},"x":{}}}',manual,
    '{"mcpServers":{"source_intake":{"command":"secret"}}}']) {
    write(q,raw)
    const result = run('qoder')
    assert.equal(result.code,1,raw)
    assert.doesNotMatch(result.text+result.log,/secret/)
    assert.equal(read(q),raw)
    assert.equal(existsSync(join(qoder,skill)),false)
    assert.equal(backups(qoder).length,0)
    assert.equal(run('qoder','--uninstall').code,0)
    assert.equal(read(q),raw)
  }
})

test('用户已改注册时安装和卸载均停止，移除自建配置时保留原有同名 Skill',t=>{
  const {run,q,qoder,skill} = fixture(t)
  write(join(qoder,skill),'private')
  assert.equal(run('qoder').code,0)
  assert.equal(read(join(qoder,skill)),'private')
  const initial = read(q)
  const user = doc(q)
  user.mcpServers.source_intake.args.push('custom')
  const updated = JSON.stringify(user)
  write(q,updated)
  assert.equal(run('qoder').code,1)
  assert.equal(run('qoder','--uninstall').code,1)
  assert.equal(read(q),updated)
  write(q,initial)
  assert.equal(run('qoder','--uninstall').code,0)
  assert.equal(existsSync(q),false)
  assert.equal(read(join(qoder,skill)),'private')
})

test('拒绝锁冲突、硬链接及重定向目录，绝不写入目标',t=>{
  const {run,q,w,home,qoder,workbuddy} = fixture(t)
  const lock = join(qoder,'.source-intake-setup.lock')
  write(lock,'other')
  assert.equal(run('qoder').code,1)
  assert.equal(read(lock),'other')
  assert.ok(!existsSync(q))
  rmSync(lock)
  const external = join(home,'other')
  const original = '{"mcpServers":{}}'
  write(join(external,'settings.json'),original)
  linkSync(join(external,'settings.json'),q)
  assert.equal(run('qoder').code,1)
  assert.equal(read(q),original)
  symlinkSync(external,workbuddy,process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal(run('workbuddy').code,1)
  assert.equal(existsSync(w),false)
  assert.deepEqual(readdirSync(external),['settings.json'])
})
