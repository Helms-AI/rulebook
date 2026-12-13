import { commitDurably, journalLocation } from '../../lib/journal.mjs';
import type { FileBody } from '../../lib/transaction-contracts.d.mts';
import { join } from 'node:path';

const [directory, count] = process.argv.slice(2);
if (!directory || !count) throw new Error('Expected a scope directory and write count');
const changes = new Map<string,FileBody>([
  [join(directory, 'one.md'), 'replacement'],
  [join(directory, 'two.md'), null],
  [join(directory, 'three.md'), 'created'],
]);
let writes = 0;
commitDurably(journalLocation(directory), changes, new Map(), () => {
  if (++writes === Number(count)) process.kill(process.pid, 'SIGKILL');
});
