import { exceedsCoverageFloor } from './coverage-floor.mts';
import { readFileSync, realpathSync } from 'node:fs';

const required = [
  'lib/adapters.mjs',
  'lib/analysis.mjs',
  'lib/auditor.mjs',
  'lib/bootstrap.mjs',
  'lib/hub-subscriptions.mjs',
  'lib/hub-subscription-store.mjs',
  'lib/config-decode.mjs',
  'lib/docs.mjs',
  'lib/frontmatter.mjs',
  'lib/globs.mjs',
  'lib/governance.mjs',
  'lib/guard-provider.mjs',
  'lib/cli-options.mjs',
  'lib/directory-watch.mjs',
  'lib/workspace-scan.mjs',
  'lib/optimizers/extraction.mjs',
  'lib/harness-registry.mjs',
  'lib/harness-homes.mjs',
  'lib/hub-catalog.mjs',
  'lib/hub-resolution.mjs',
  'lib/hub-pull.mjs',
  'lib/hub-decode.mjs',
  'lib/hub-git.mjs',
  'lib/hub-graph.mjs',
  'lib/hub-registration.mjs',
  'lib/hub-target.mjs',
  'lib/hub-manifest.mjs',
  'lib/hub-packs.mjs',
  'lib/hub-materialization.mjs',
  'lib/journal.mjs',
  'lib/migrator.mjs',
  'lib/optimizers/interview.mjs',
  'lib/optimizers/types.mjs',
  'lib/simulation.mts',
  'lib/spi-decode.mjs',
  'lib/spi-dispatch.mjs',
  'lib/spi-version.mjs',
  'lib/transaction.mjs',
  'lib/transports/archive.mjs',
  'lib/transports/bridge.mjs',
  'lib/transports/pages.mjs',
  'lib/transports/provider-decode.mjs',
  'lib/transports/snapshot.mjs',
  'lib/transports/types.mjs',
];
const metrics = ['lines', 'statements', 'functions', 'branches'];

function field(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null || !Object.hasOwn(value, key)) {
    throw new Error('Missing coverage field ' + key);
  }
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

const summary: unknown = JSON.parse(readFileSync('coverage/coverage-summary.json', 'utf8'));
const aggregate = field(summary, 'total');
for (const metric of metrics) {
  const data = field(aggregate, metric);
  const total = field(data, 'total');
  const covered = field(data, 'covered');
  if (typeof total !== 'number' || typeof covered !== 'number' || !exceedsCoverageFloor({total, covered})) {
    throw new Error(`Rulebook requires more than 95% ${metric} coverage, received ${covered}/${total}`);
  }
}
for (const file of required) {
  const report = field(summary, realpathSync(file));
  for (const metric of metrics) {
    const data = field(report, metric);
    const total = field(data, 'total');
    const covered = field(data, 'covered');
    if (typeof total !== 'number' || !Number.isSafeInteger(total) || total <= 0 || covered !== total) {
      throw new Error(`${file} requires full ${metric} coverage, received ${covered}/${total}`);
    }
  }
}
