import { build } from 'esbuild';
import { mkdir, readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
process.chdir(fileURLToPath(new URL('.', import.meta.url)));
await mkdir('.test-build', {recursive:true});
const requested = new Set(process.argv.slice(2).map(name => name + '.test.ts'));
const tests = (await readdir('test')).filter(t=>t.endsWith('.test.ts') && (!requested.size || requested.has(t))).sort();
if(requested.size && tests.length!==requested.size) throw Error('部分测试不存在');
if (!tests.length) throw Error('缺少测试');
await build({
  entryPoints:tests.map(t=>'test/'+t), bundle:true, external:['jsdom'], platform:'node', format:'esm',
  outdir:'.test-build', target:'node22', sourcemap:'inline', charset:'utf8',
  banner:{js:"import {createRequire as _intakeRequire} from 'node:module';const require=_intakeRequire(import.meta.url);"}
});
const result = spawnSync(process.execPath,['--enable-source-maps','--test','--test-concurrency=3','--test-reporter=spec',
  ...tests.map(t=>'.test-build/'+t.replace(/\.ts$/,'.js'))],{stdio:'inherit'});
process.exitCode = result.status ?? 1;
