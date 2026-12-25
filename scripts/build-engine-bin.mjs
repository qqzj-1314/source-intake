import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { detectPython } from '../plugin/engine.mjs';

const run = promisify(execFile);
const project = fileURLToPath(new URL('../', import.meta.url));
const scriptsDir = join(project, 'skill', 'source-intake', 'scripts');
const buildDir = join(project, 'build');
const distDir = join(buildDir, 'engine-bin');
const venvDir = join(buildDir, 'pyinstaller-venv');
const workDir = join(buildDir, 'pyinstaller-work');
const specDir = join(buildDir, 'pyinstaller-spec');
const stampPath = join(distDir, '.build-stamp.json');
const ENTRIES = ['source_intake.py', 'requirement_context.py', 'requirement_index.py', 'requirement_handoff.py'];
const EXTRA_SOURCES = ['handoff_store.py'];
const PYINSTALLER_REQ = 'pyinstaller>=6.0,<7.0';
const exeSuffix = process.platform === 'win32' ? '.exe' : '';

async function capture(cmd, args, timeout = 300_000) {
  return run(cmd, args, {
    windowsHide: true,
    timeout,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
  });
}

async function computeStamp() {
  const hash = createHash('sha256');
  hash.update(PYINSTALLER_REQ);
  for (const name of [...ENTRIES, ...EXTRA_SOURCES]) {
    hash.update(name);
    hash.update(await readFile(join(scriptsDir, name)));
  }
  return hash.digest('hex');
}

function allBinariesPresent() {
  return ENTRIES.every(name => existsSync(join(distDir, basename(name, '.py') + exeSuffix)));
}

async function main() {
  const force = process.argv.includes('--force');
  const stamp = await computeStamp();
  if (!force && allBinariesPresent() && existsSync(stampPath)) {
    const previous = JSON.parse(await readFile(stampPath, 'utf8')).catch(() => null);
    if (previous?.sha256 === stamp) {
      console.log(`引擎可执行文件已是最新，跳过 PyInstaller 构建：${distDir}`);
      return;
    }
  }

  await mkdir(distDir, { recursive: true });
  const basePython = process.env.SOURCE_INTAKE_PYTHON || await detectPython();
  const venvPython = process.platform === 'win32'
    ? join(venvDir, 'Scripts', 'python.exe')
    : join(venvDir, 'bin', 'python');

  if (!existsSync(venvPython)) {
    console.log('创建 PyInstaller 独立虚拟环境…');
    await capture(basePython, ['-m', 'venv', venvDir], 180_000);
  }

  try {
    await capture(venvPython, ['-m', 'PyInstaller', '--version'], 60_000);
  } catch {
    console.log(`安装 ${PYINSTALLER_REQ} 到构建虚拟环境…`);
    try {
      await capture(venvPython, ['-m', 'pip', 'install', '--disable-pip-version-check', PYINSTALLER_REQ], 300_000);
    } catch (error) {
      console.warn(`默认 PyPI 源安装失败，尝试清华镜像：${error.message?.slice(0, 200)}`);
      await capture(venvPython, [
        '-m', 'pip', 'install', '--disable-pip-version-check',
        '-i', 'https://pypi.tuna.tsinghua.edu.cn/simple', PYINSTALLER_REQ,
      ], 300_000);
    }
  }

  for (const entry of ENTRIES) {
    const name = basename(entry, '.py');
    console.log(`PyInstaller 打包 ${name}${exeSuffix}…`);
    await capture(venvPython, [
      '-m', 'PyInstaller',
      '--noconfirm', '--clean', '--onefile', '--log-level', 'WARN',
      '--name', name,
      '--paths', scriptsDir,
      '--distpath', distDir,
      '--workpath', join(workDir, name),
      '--specpath', join(specDir, name),
      join(scriptsDir, entry),
    ], 300_000);
  }

  if (!allBinariesPresent()) throw new Error('PyInstaller 构建后缺少预期的可执行文件');
  await writeFile(stampPath, JSON.stringify({ sha256: stamp, builtAt: new Date().toISOString() }, null, 2) + '\n');
  console.log(`引擎可执行文件已就绪：${distDir}`);
}

main().catch(error => {
  console.error(error.stderr || error.message || error);
  process.exit(1);
});
