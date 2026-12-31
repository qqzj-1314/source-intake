import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {test} from 'node:test'
import {createHost} from '../host.mjs'

const config = 'intake.profile.v1'
const selection = 'practice.selection'
const database = 'universal-host.sqlite3'
const windows = process.platform === 'win32'

function fixture(t) {
  // The Windows runner can expose TEMP using an 8.3 alias. Pass the actual
  // directory to the host so that only the links created below are rejected.
  const root = mkdtempSync(path.join(realpathSync.native(tmpdir()),'intake-host-'))
  t.after(() => rmSync(root,{recursive:true,force:true,maxRetries:3}))
  const home = path.join(root,'私有目录')
  mkdirSync(home,{mode:0o700})
  return {root,home}
}

test('设置和选择跨进程保留，拒绝将凭据字段混入普通设置',async t => {
  const {home} = fixture(t)
  const profile = {account:'测试别名',acceptor:'接收人',baseDir:home,generation:randomUUID(),useUserEnv:false}
  const item = {id:'consult',query:'检索内容',scroll:154}
  const {storage} = createHost(home)
  assert.equal(await storage.get(config),null)
  await storage.set(config,profile)
  const url = new URL('../host.mjs',import.meta.url)
  const code = 'import {createHost} from '+JSON.stringify(url.href)+'; const {storage}=createHost(process.argv[1]);'+
    'await storage.set("practice.selection",JSON.parse(process.argv[2]));'+
    'console.log(JSON.stringify(await storage.get("intake.profile.v1")));'
  const child = execFileSync(process.execPath,['--input-type=module','-e',code,home,JSON.stringify(item)],{
    windowsHide:true,encoding:'utf8',env:{SystemRoot:process.env.SystemRoot},timeout:15000,
  })
  assert.deepEqual(JSON.parse(child),profile)
  assert.deepEqual(await storage.get(selection),item)
  await assert.rejects(storage.set(config,{...profile,token:'fake-token'}))
  await assert.rejects(storage.set(config,{...profile,gateway:'fake-key'}))
  await assert.rejects(storage.set(selection,{...item,query:{secret:'fake-key'}}))
  await assert.rejects(storage.set('../outside',{}))
  assert.deepEqual(await createHost(home).storage.get(config),profile)
  assert.deepEqual(readdirSync(home),[database])
})

test('拒绝重定向的目录以及带硬链接的数据库和 SQLite 辅助文件',async t => {
  const {root,home} = fixture(t)
  const alias = path.join(root,'redirect')
  symlinkSync(home,alias,windows?'junction':'dir')
  assert.throws(() => createHost(alias),/链接/)
  assert.throws(() => createHost('.'),/链接/)
  const outside = path.join(root,'outside')
  writeFileSync(outside,'原始内容')
  for (const suffix of ['','-journal','-wal','-shm']) {
    const folder = path.join(home,'db'+suffix)
    mkdirSync(folder)
    const {storage} = createHost(folder)
    linkSync(outside,path.join(folder,database+suffix))
    await assert.rejects(storage.get(config),/链接/)
    await assert.rejects(storage.set(config,{account:'合成'}),/链接/)
  }
  assert.equal(readFileSync(outside,'utf8'),'原始内容')
})

test('工作区诊断返回空列表，仅将本机文件交给注入的打开方法',async t => {
  const {home} = fixture(t)
  const calls = []
  const {host} = createHost(home,{openFile:async (...args) => calls.push(args)})
  assert.deepEqual(await host.call('workspace.list'),{workspaces:[],truncated:false})
  const args = {root:home,relative:'project/示例.js'}
  assert.deepEqual(await host.call('local.open',args),{opened:true})
  await assert.rejects(host.call('local.open',{root:home,relative:'../outside'}))
  await assert.rejects(host.call('editor.open',args))
  await assert.rejects(createHost(home).host.call('local.open',args))
  assert.deepEqual(calls,[[home,args.relative]])
})

test('Windows DPAPI 密文跨宿主可读，篡改和删除后不使用旧缓存',{skip:!windows},async t => {
  const {home} = fixture(t)
  const {host} = createHost(home)
  assert.deepEqual(await host.call('secrets.protection'),{status:'os-keyring'})
  const key = 'bos.'+randomUUID()
  const token = 'synthetic-'+randomUUID()
  const value = JSON.stringify({gateway:'合成值 " $ &',token})
  await host.call('secrets.set',{key,value})
  for (const name of readdirSync(home)) {
    const bytes = readFileSync(path.join(home,name))
    assert.ok(!bytes.includes(token) && !bytes.includes(Buffer.from(value).toString('base64')))
  }
  const other = createHost(home).host
  assert.deepEqual(await other.call('secrets.get',{key}),{value})
  const db = new DatabaseSync(path.join(home,database))
  try { db.prepare('UPDATE secrets SET cipher=? WHERE key=?').run(Buffer.from('damaged'),key) }
  finally { db.close() }
  await assert.rejects(other.call('secrets.get',{key}),/凭据/)
  assert.deepEqual(await other.call('secrets.delete',{key}),{deleted:true})
  assert.deepEqual(await host.call('secrets.get',{key}),{value:null})
})

test('系统凭据保护不可用时禁止保存，普通设置仍可用',async t => {
  const {home} = fixture(t)
  // Use an isolated process with an invalid system directory on Windows.
  const url = new URL('../host.mjs',import.meta.url)
  const code = 'import {createHost} from '+JSON.stringify(url.href)+'; import assert from "node:assert/strict";'+
    'if(process.platform==="win32") process.env.SystemRoot="invalid";'+
    'const {host,storage}=createHost(process.argv[1]);'+
    'assert.equal((await host.call("secrets.protection")).status,"none");'+
    'await assert.rejects(host.call("secrets.set",{key:"bos.example",value:"synthetic"}));'+
    'await storage.set("intake.profile.v1",{account:"演示"});'
  execFileSync(process.execPath,['--input-type=module','-e',code,home],{
    windowsHide:true,env:{SystemRoot:process.env.SystemRoot},timeout:15000,
  })
  assert.deepEqual(await createHost(home).storage.get(config),{account:'演示'})
})
