import fs from 'node:fs';
import { migrateConfig } from '../../lib/config.mjs';

const [repoRoot, scope, count] = process.argv.slice(2);
if (!repoRoot || (scope !== 'global' && scope !== 'project')) throw new Error('Expected root and scope');
const rename = fs.renameSync;
let written = 0;
fs.renameSync = (before, after): void => {
  rename(before, after);
  if (++written === Number(count)) process.kill(process.pid,'SIGKILL');
};
migrateConfig({repoRoot, scope, dryRun:false});
