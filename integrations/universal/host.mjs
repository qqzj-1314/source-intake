import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {closeSync, lstatSync, openSync, realpathSync} from 'node:fs'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'

const windows = process.platform === 'win32'
const locationError = () => Error('本机设置目录或数据库经过链接重定向，已停止读写。')
const secretError = () => Error('Windows 当前用户凭据保护不可用，或保存的凭据无法解密。')
const allowed = new Map([
  ['intake.profile.v1', {account:'string', acceptor:'string', baseDir:'string', generation:'string', slot:'string', useUserEnv:'boolean'}],
  ['practice.selection', {id:'string', query:'string', scroll:'number'}],
])

// Do not persist an entire settings form. In particular, token and gateway
// belong only to the encrypted channel, even if a caller supplies them here.
function preference(key, value) {
  const fields = allowed.get(key)
  if (!fields || !value || typeof value !== 'object' || Array.isArray(value)) throw Error('本机设置字段无效。')
  const entries = Object.entries(value)
  for (const [k,v] of entries) {
    if (!Object.hasOwn(fields,k) || typeof v !== fields[k] || (typeof v === 'number' && !Number.isFinite(v)) ||
        (typeof v === 'string' && v.length > 1024)) throw Error('本机设置字段无效。')
  }
  return Object.fromEntries(entries)
}

function checkedHome(home) {
  if (typeof home !== 'string' || !path.isAbsolute(home) || (windows && !/^[a-z]:[\\/]/i.test(home))) throw locationError()
  const root = path.resolve(home)
  if (root === path.parse(root).root || !lstatSync(root).isDirectory() || path.relative(root,realpathSync.native(root)))
    throw locationError()
  return root
}

// One short SQLite transaction per key. Different processes can update the
// profile and practice selection without rewriting each other's snapshots.
function database(home, operation) {
  const file = path.join(checkedHome(home),'universal-host.sqlite3')
  for (const suffix of ['','-journal','-wal','-shm']) {
    const info = lstatSync(file+suffix,{throwIfNoEntry:false})
    if (info && (!info.isFile() || info.nlink !== 1 || info.isSymbolicLink())) throw locationError()
    if (!suffix && !info) {
      try { closeSync(openSync(file,'wx',0o600)) }
      catch (err) { if (err.code !== 'EEXIST') throw err }
    }
  }
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.nlink !== 1 || path.relative(file,realpathSync.native(file))) throw locationError()
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; '+
      'CREATE TABLE IF NOT EXISTS preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT; '+
      'CREATE TABLE IF NOT EXISTS secrets (key TEXT PRIMARY KEY, cipher BLOB NOT NULL) STRICT;')
    return operation(db)
  } finally { db.close() }
}

// Only the operation is interpolated. Both the secret and the slot-specific
// entropy travel through pipes, never through argv, environment or a file.
function dpapi(key, bytes, decrypt = false) {
  const system = process.env.SystemRoot || 'C:\\Windows'
  if (!windows || !/^[a-z]:[\\/]/i.test(system)) throw secretError()
  const program = path.join(system,'System32','WindowsPowerShell','v1.0','powershell.exe')
  // A service or CI runner may have no interactive desktop. Preserve the
  // Windows profile and temp paths needed by .NET, never the BOS environment.
  const env = {
    SystemRoot:system, WINDIR:system, Path:path.join(system,'System32'),
    PSModulePath:path.join(path.dirname(program),'Modules'),
  }
  for (const name of ['TEMP','TMP','USERPROFILE','APPDATA','LOCALAPPDATA','ProgramData','ProgramFiles','SystemDrive']) {
    if (process.env[name]) env[name]=process.env[name]
  }
  const script = [
    "$ErrorActionPreference='Stop'",
    // Load Windows PowerShell's framework assembly without module discovery.
    "[void][Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a')",
    '$stream = [IO.MemoryStream]::new()',
    '[Console]::OpenStandardInput().CopyTo($stream)',
    '$inputBytes = $stream.ToArray()',
    '$result = [System.Security.Cryptography.ProtectedData]::'+(decrypt?'Unprotect':'Protect')+
      '($inputBytes[32..($inputBytes.Length-1)], $inputBytes[0..31], [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::OpenStandardOutput().Write($result,0,$result.Length)',
  ].join(';')
  const entropy = createHash('sha256').update('source-intake/universal/v1/'+key).digest()
  return new Promise((resolve,reject) => {
    const child = execFile(program,['-NoLogo','-NoProfile','-NonInteractive','-Command',script],{
      windowsHide:true, timeout:15000, maxBuffer:512*1024, encoding:'buffer',
      cwd:path.dirname(program), env,
    }, (error,output) => {
      if (error || !output.length) reject(secretError())
      else resolve(output)
    })
    child.stdin?.on('error',() => reject(secretError()))
    child.stdin?.end(Buffer.concat([entropy,bytes]))
  })
}

async function probeProtection() {
  if (!windows) return false
  try {
    const sample = Buffer.from('source-intake')
    const sealed = await dpapi('probe',sample)
    return !sealed.equals(sample) && (await dpapi('probe',sealed,true)).equals(sample)
  } catch { return false }
}

export function createHost(home,{openFile} = {}) {
  const root = checkedHome(home)
  const use = operation => database(root,operation)
  const storage = {
    async get(key) {
      if (!allowed.has(key)) throw Error('不支持的本机设置。')
      const row = use(db => db.prepare('SELECT value FROM preferences WHERE key=?').get(key))
      if (!row) return null
      try { return preference(key,JSON.parse(row.value)) }
      catch { throw Error('本机设置已损坏，请核对设置数据库。') }
    },
    async set(key,value) {
      const data = JSON.stringify(preference(key,value))
      use(db => db.prepare('INSERT OR REPLACE INTO preferences VALUES (?,?)').run(key,data))
    },
  }
  let protection, cached
  const available = () => protection ??= probeProtection()
  async function call(method,params = {}) {
    if (method === 'workspace.list') return {workspaces:[], truncated:false}
    if (method === 'local.open') {
      const {root,relative} = params
      if (!openFile || typeof root !== 'string' || !path.isAbsolute(root) || typeof relative !== 'string' ||
          relative.split(/[\\/]/).some(s => !s || s === '.' || s === '..' || /[:\0]/.test(s)))
        throw Error('无法打开该本机文件。')
      await openFile(root,relative)
      return {opened:true}
    }
    if (method === 'secrets.protection') return {status:await available()?'os-keyring':'none'}
    if (!['secrets.get','secrets.set','secrets.delete'].includes(method)) throw Error('本机版不支持此宿主操作。')
    const {key,value} = params
    if (typeof key !== 'string' || !/^[\w.-]{1,100}$/.test(key)) throw Error('凭据编号无效。')
    if (method === 'secrets.delete') {
      cached = undefined
      const result = use(db => db.prepare('DELETE FROM secrets WHERE key=?').run(key))
      return {deleted:!!result.changes}
    }
    if (!await available()) throw secretError()
    if (method === 'secrets.set') {
      if (typeof value !== 'string' || !value || Buffer.byteLength(value) > 256*1024) throw Error('凭据为空或过长。')
      const cipher = await dpapi(key,Buffer.from(value))
      use(db => db.prepare('INSERT OR REPLACE INTO secrets VALUES (?,?)').run(key,cipher))
      cached = {key,cipher,value}
      return {saved:true}
    }
    const row = use(db => db.prepare('SELECT cipher FROM secrets WHERE key=?').get(key))
    if (!row) {
      if (cached?.key === key) cached = undefined
      return {value:null}
    }
    if (!row.cipher.length || row.cipher.length > 512*1024) throw secretError()
    // profile.current() runs on every panel call. Reuse one decryption only
    // while the persisted ciphertext and slot still match across processes.
    if (cached?.key === key && cached.cipher.equals(row.cipher)) return {value:cached.value}
    const cipher = Buffer.from(row.cipher)
    const plain = (await dpapi(key,cipher,true)).toString('utf8')
    cached = {key,cipher,value:plain}
    return {value:plain}
  }
  return {storage,host:{call}}
}
