import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {tmpdir} from 'node:os';
import {lstat, realpath} from 'node:fs/promises';
const exec = promisify(execFile);

import { pythonRuntime } from './engine';
import {fileURLToPath} from 'node:url';

export async function validateSelection(raw: unknown): Promise<string[]> {
  if (!Array.isArray(raw) || raw.length>100) throw Error('请每次选择不超过 100 个文件。');
  const files: string[]=[];
  for (const file of raw) {
    if (typeof file!=='string' || !path.isAbsolute(file) || /[\x00-\x1f]/.test(file) ||
        (process.platform==='win32' && (!/^[A-Za-z]:\\/.test(file)||file.slice(2).includes(':'))) ||
        /\.(?:lnk|url|scf)$/i.test(file)) throw Error('仅接受本机文件，不支持快捷方式。');
    const actual=await realpath(file);
    const info=await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || path.relative(file,actual)!=='') throw Error('文件包含链接或无法使用。');
    if(!files.includes(actual)) files.push(actual);
  }
  return files;
}

let busy=false;
export function selectFiles(initial?:string,signal?:AbortSignal) { return pick(false,initial,signal) }
export function selectSourceRoot(signal?:AbortSignal) { return pick(true,undefined,signal) }

async function pick(folder:boolean,initial?:string,signal?:AbortSignal) {
  if(busy) throw Error('已有文件选择窗口，请先完成选择。');
  if(process.platform!=='win32') throw Error('当前文件选择器仅支持 Windows。');
  const script=fileURLToPath(new URL('./runtime/picker.py',import.meta.url));
  busy=true;
  try {
    const interpreter=await pythonRuntime(path.dirname(script));
    const gui=path.join(path.dirname(interpreter.path),'pythonw.exe');
    const {stdout}=await exec(gui,['-I','-S','-B','-X','utf8',script,...(folder ? ['--folder'] : [])],{
      windowsHide:false, cwd:tmpdir(),env:{...process.env,INTAKE_INITIAL:initial||''}, encoding:'utf8',
      timeout:110_000, maxBuffer:256*1024,signal
    });
    const chosen:unknown=JSON.parse(stdout.replace(/^\uFEFF/,'').trim());
    if(folder){
      if(!Array.isArray(chosen)||chosen.length>1||chosen.some(x=>typeof x!=='string'||!path.isAbsolute(x)))throw Error();
      return chosen as string[];
    }
    return await validateSelection(chosen);
  } catch {
    throw Error('选择未完成。请检查 Windows 文件窗口并选择本机普通文件。');
  } finally { busy=false }
}
