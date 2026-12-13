import { spawnSync } from 'node:child_process';
import { existsSync, renameSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

interface MutationSuite {
  readonly module: string;
  readonly extension: 'mjs' | 'mts';
  readonly source?: string;
  readonly testFilter?: string;
}
const suites: readonly MutationSuite[] = [
  {module:'harness-registry',extension:'mjs',testFilter:'--test-name-pattern="registry snapshots|all combinations"'},
  {module:'workspace-scan',extension:'mjs'},
  {module:'directory-watch',extension:'mjs'},
  {module:'guard-provider',extension:'mjs'},
  {module:'config-decode',extension:'mjs'},
  {module:'hub-packs',extension:'mjs'},
  {module:'simulation',extension:'mts'},
  {module:'spi-version',extension:'mjs'},
  {module:'optimizer-core',source:'optimizers/types',extension:'mjs'},
  {module:'governance',extension:'mjs'},
  {module:'spi-dispatch',extension:'mjs',testFilter:'--test-skip-pattern="exec provider"'},
];

function runSuite(suite: MutationSuite): boolean {
  const report = resolve('reports/mutation/mutation.json');
  rmSync(report, {force:true});
  const command = ['node','--experimental-strip-types','--test',suite.testFilter,
    `test/${suite.module}.test.mts`].filter(Boolean).join(' ');
  const result = spawnSync(process.execPath, [
    resolve('node_modules/@stryker-mutator/core/bin/stryker.js'), 'run',
    '--mutate', `lib/${suite.source ?? suite.module}.${suite.extension}`, '--commandRunner.command', command,
  ], {stdio:'inherit'});
  if (result.error) throw result.error;
  if (!existsSync(report)) throw new Error('No mutation report for ' + suite.module);
  renameSync(report, resolve('reports/mutation', suite.module + '.json'));
  return result.status === 0;
}

const requested = new Set(process.argv.slice(2));
const selected = suites.filter(suite => !requested.size || requested.has(suite.module));
if (requested.size && selected.length !== requested.size) throw new Error('Unknown mutation suite');
const failed = selected.filter(suite => !runSuite(suite));
if (failed.length) throw new Error('Mutation gate failed for ' + failed.map(suite=>suite.module).join(', '));
