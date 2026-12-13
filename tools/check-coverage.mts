import { readFileSync, realpathSync } from 'node:fs';

const required = ['lib/docs.mjs', 'lib/optimizers/types.mjs', 'lib/optimizers/interview.mjs', 'lib/transports/archive.mjs', 'lib/transports/types.mjs', 'lib/journal.mjs', 'lib/harness-registry.mjs', 'lib/adapters.mjs', 'lib/frontmatter.mjs', 'lib/globs.mjs', 'lib/governance.mjs', 'lib/transaction.mjs', 'lib/simulation.mts', 'lib/spi-dispatch.mjs'];
const metrics = ['lines', 'statements', 'functions', 'branches'];

function field(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null || !Object.hasOwn(value, key)) {
    throw new Error('Missing coverage field ' + key);
  }
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

const summary: unknown = JSON.parse(readFileSync('coverage/coverage-summary.json', 'utf8'));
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
