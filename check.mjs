// Run the shipped MCP server against a fresh local profile, with no client SDK.
// Child output can contain machine paths and data. Only fixed messages leave this process.
import {spawn} from 'node:child_process'
import {mkdtemp,realpath,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'

const entry = fileURLToPath(new URL('./mcp.mjs', import.meta.url))
const expected = new Set([
  'intake_status','intake_bos_status','intake_bos_query','intake_plan','intake_apply',
  'intake_history','intake_context','intake_append_handoff','intake_list_requirements',
  'intake_source_map','intake_directory_search','intake_recent','intake_open_workbench',
])
const hints = {
  node:'请安装 Node.js 22.19 或更高版本，再打开新的终端重试。',
  temp:'请确认本机临时目录可写，并留有可用空间。',
  start:'请确认已解压完整的通用包，并在当前终端检查 Python 3.10 或更高版本是否可用。',
  tools:'MCP 工具清单不符合此版本要求。请重新下载完整通用包，避免混用不同版本的文件。',
  status:'请检查 Python 3.10 或更高版本，以及通用包内的 Python 脚本是否齐全。',
  map:'源码地图查询失败。请核对工作台和内置地图文件是否齐全，并确认临时目录可写。',
  close:'本机 MCP 进程未正常退出，请关闭占用程序后重试。',
}
let phase = 'node', timedOut = false
function check(ok) { if (!ok) throw Error() }

function isolatedEnv(home) {
  const env = {}
  for (const key of ['PATH','PATHEXT','SystemRoot','WINDIR','ComSpec','ProgramFiles',
    'ProgramFiles(x86)','ProgramData','SystemDrive','SOURCE_INTAKE_PYTHON']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  for (const key of ['TMP','TEMP','TMPDIR','LOCALAPPDATA','APPDATA','USERPROFILE','HOME']) env[key] = home
  env.PYTHONDONTWRITEBYTECODE = '1'
  env.PYTHONNOUSERSITE = '1'
  return env
}

async function probe(home) {
  phase = 'start'
  const child = spawn(process.execPath, [entry], {
    cwd:home, env:isolatedEnv(home), windowsHide:true, shell:false, stdio:['pipe','pipe','ignore'],
  })
  const lines = createInterface({input:child.stdout,crlfDelay:Infinity})
  const responses = lines[Symbol.asyncIterator]()
  const closed = new Promise(resolve => child.once('close',resolve))
  function stop() {
    lines.close()
    child.stdin.destroy()
    child.stdout.destroy()
    if (child.exitCode === null) child.kill('SIGKILL')
  }
  child.once('error',stop)
  child.stdin.on('error',stop)
  child.stdout.on('error',stop)
  const timeout = setTimeout(() => { timedOut = true; stop() }, 45000)
  let id = 0
  function send(msg) {
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',...msg})+'\n')
  }
  async function rpc(method,params) {
    send({id:++id,method,params})
    for (;;) {
      const line = await responses.next()
      check(!line.done && !timedOut)
      const msg = JSON.parse(line.value)
      check(msg.jsonrpc === '2.0')
      if (msg.id === undefined && typeof msg.method === 'string') continue
      check(msg.id === id && !msg.error && msg.result)
      return msg.result
    }
  }
  async function call(name,args = {}) {
    const reply = await rpc('tools/call',{name,arguments:args})
    check(!reply.isError && reply.structuredContent)
    return reply.structuredContent
  }
  try {
    const hello = await rpc('initialize',{
      protocolVersion:'2025-06-18', capabilities:{}, clientInfo:{name:'source-intake-check',version:'1.0.0'},
    })
    check(hello.protocolVersion && hello.capabilities?.tools)
    send({method:'notifications/initialized'})
    phase = 'tools'
    const {tools,nextCursor} = await rpc('tools/list',{})
    check(!nextCursor && Array.isArray(tools) && tools.length === 13 &&
      new Set(tools.map(t => t.name)).size === 13 && tools.every(t => expected.has(t.name) && !/bot/i.test(t.name)))
    phase = 'status'
    check((await call('intake_status')).ok === true)
    phase = 'map'
    const {total,count,rows} = await call('intake_source_map',{query:'60335',limit:1})
    check(Number.isSafeInteger(total) && total > 0 && Number.isSafeInteger(count) && count >= 0 &&
      count <= total && Array.isArray(rows) && rows.length === Math.min(count,1))
    phase = 'close'
    child.stdin.end()
    check(await closed === 0 && !timedOut)
  } finally {
    clearTimeout(timeout)
    stop()
    await closed
  }
}

try {
  const [major,minor] = process.versions.node.split('.').map(Number)
  check(major > 22 || major === 22 && minor >= 19)
  phase = 'temp'
  const home = await mkdtemp(join(await realpath(tmpdir()),'source-intake-check-'))
  try { await probe(home) }
  finally { await rm(home,{recursive:true,force:true,maxRetries:3}) }
  console.log('自检通过。MCP 已连接，13 个工具齐全，无 Bot 工具。Python 导入引擎和源码地图查询正常。')
  console.log('本次使用临时账号，未检查客户端授权、BOS 或医院连接。')
} catch {
  console.error('本机自检'+(timedOut ? '超时' : '失败')+'。'+hints[phase])
  process.exitCode = 1
}
