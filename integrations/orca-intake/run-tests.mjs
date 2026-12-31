import { build } from 'esbuild';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
process.chdir(fileURLToPath(new URL('.', import.meta.url)));
const requested = new Set(process.argv.slice(2).map(name => name + '.test.ts'));
const tests = (await readdir('test')).filter(t=>t.endsWith('.test.ts') && (!requested.size || requested.has(t))).sort();
if(requested.size && tests.length!==requested.size) throw Error('部分测试不存在');
if (!tests.length) throw Error('缺少测试');
// Keep import.meta.url one level below the plugin. A run owns only its own
// output, so concurrent focused runs cannot overwrite or clean each other.
const outdir = await mkdtemp('.test-build-');
try {
  await build({
    absWorkingDir:process.cwd(),
    entryPoints:tests.map(t=>'test/'+t), bundle:true, splitting:true, external:['jsdom'], platform:'node', format:'esm',
    outdir, target:'node22', sourcemap:'linked', charset:'utf8',
    banner:{js:"import {createRequire as _intakeRequire} from 'node:module';const require=_intakeRequire(import.meta.url);"}
  });
  const result = spawnSync(process.execPath,['--enable-source-maps','--test','--test-concurrency=3','--test-reporter=spec',
    ...tests.map(t=>outdir+'/'+t.replace(/\.ts$/,'.js'))],{stdio:'inherit'});
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  await rm(outdir, {recursive:true, force:true, maxRetries:3});
}
