import { homedir } from 'node:os';
import * as path from 'node:path';
import { mkdir, lstat, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export function privateHome() {
  const local = process.env.LOCALAPPDATA || path.join(homedir(), '.local','share');
  if (!path.isAbsolute(local)) throw Error('无法定位当前用户的本机存储。');
  return path.join(local,'SourceIntakeOrca');
}

export async function ensureDirectory(root:string) {
  if(!path.isAbsolute(root)||path.parse(root).root===root || (process.platform==='win32' && !/^[a-z]:\\/i.test(root)))
    throw Error('需要本机独立目录。');
  const normalized=path.resolve(root);
  const base=path.parse(normalized).root;
  let current=base;
  for(const part of normalized.slice(base.length).split(path.sep)) {
    current=path.join(current,part);
    let info=await lstat(current).catch((e:NodeJS.ErrnoException)=>{
      if(e.code!=='ENOENT') throw e;
    });
    if(!info){
      try{await mkdir(current,{mode:0o700})}
      catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST') throw e}
      // Another window may have created the path meanwhile.
      info=await lstat(current);
    }
    if(!info.isDirectory()||info.isSymbolicLink()) throw Error('目录被重定向，已停止写入。');
  }
  if(path.relative(normalized,await realpath(normalized))!=='') throw Error('目录实际位置不一致。');
  return normalized;
}

export async function createOnce(root:string,name:string,value:string) {
  if(path.basename(name)!==name || /[\\/:]/.test(name)||['.','..'].includes(name)) throw Error('文件名无效。');
  const file=path.join(await ensureDirectory(root),name);
  try { await writeFile(file,value,{flag:'wx',mode:0o600}); }
  catch(e) { if((e as NodeJS.ErrnoException).code!=='EEXIST') throw e; }
  const info=await lstat(file);
  if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1) throw Error('目标不是受支持的普通文件，未写入。');
  return file;
}

// Only named, plugin-private databases. The frame cannot supply a path or SQL.
export async function openState(root:string = privateHome()) {
  const dir=await ensureDirectory(root);
  const filename=path.join(dir,'state.sqlite3');
  for(const suffix of ['','-wal','-shm','-journal']){
    const info=await lstat(filename+suffix).catch((e:NodeJS.ErrnoException)=>{if(e.code==='ENOENT')return;throw e});
    if(info && (!info.isFile()||info.isSymbolicLink()||info.nlink!==1)) throw Error('插件数据库位置异常。');
  }
  const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db:DatabaseSync=new DatabaseSync(filename);
  try {
    db.exec('PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;');
    db.prepare("INSERT OR IGNORE INTO metadata VALUES ('installation',?)").run(randomUUID());
    return db;
  } catch(e){db.close();throw e}
}

export async function verifyState(root:string) {
  const id=async()=>{
    const db=await openState(root);
    try{return db.prepare("SELECT value FROM metadata WHERE key='installation'").get()?.value;}
    finally{db.close()}
  };
  const first=await id();
  if(!first||first!==await id())throw Error('本机存储复读失败。');
  return 'SQLite 已落盘并重新打开';
}
