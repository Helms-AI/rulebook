import { runHotReloadDashboardSupervisor } from '../../lib/hot-reload.mjs';
import { join } from 'node:path';

await runHotReloadDashboardSupervisor({
  entryScript: join(import.meta.dirname, 'reload-worker.mts'),
  pluginRoot: process.cwd(),
  focusHub: 'demo',
  debounceMs: 30,
});
