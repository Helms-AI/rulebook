// Worker thread entrypoint executing async streaming transports off the main thread
// for synchronous callers (`resolveHub`, `pullHubRules`, `storeHubRule`, etc.) via SharedArrayBuffer + Atomics.

import { parentPort } from 'node:worker_threads';
import { ALL_STREAM_TRANSPORTS } from './providers.mjs';
import { rehydrateSnapshot } from './snapshot.mjs';

/** @import {Request,Reply} from './provider-contracts.mjs' */
if (parentPort) {
  parentPort.on('message', async (/** @type {Request} */ req) => {
    const { action, locator, env, replyPort, signalBuf } = req;
    /** @param {Reply} message @returns {void} */
    const respond = message => replyPort.postMessage(message);
    const signal = new Int32Array(signalBuf);
    try {
      const adapter = ALL_STREAM_TRANSPORTS.find((a) => a.canHandle(locator));
      if (!adapter) {
        throw new Error(`No streaming transport adapter registered for "${locator?.transport}" (${locator?.raw})`);
      }

      if (action === 'fetch') {
        const {previousSnapshot} = req;
        const prev = previousSnapshot ? rehydrateSnapshot(previousSnapshot) : null;
        const result = await adapter.fetchSnapshot(locator, {
          env: env || process.env,
          previousSnapshot: prev,
        });
        respond({ ok: true, result });
      } else if (action === 'push') {
        if (!adapter.supportsWrite || typeof adapter.pushChanges !== 'function') {
          throw new Error(`Transport "${adapter.id}" is read-only and does not support cloneless remote writes`);
        }
        const {changeSet,currentSnapshot} = req;
        const curr = currentSnapshot ? rehydrateSnapshot(currentSnapshot) : null;
        const result = await adapter.pushChanges(locator, changeSet, {
          env: env || process.env,
          currentSnapshot: curr,
        });
        respond({ ok: true, result });
      } else {
        throw new Error(`Unknown transport worker action "${action}"`);
      }
    } catch (err) {
      respond({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      Atomics.store(signal, 0, 1);
      Atomics.notify(signal, 0, 1);
      replyPort.close();
    }
  });
}
