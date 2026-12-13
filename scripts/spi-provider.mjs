#!/usr/bin/env node
// Harness SPI v0.2 exec wire handler for `rulebook-engine@0.1` and `context-provider@1`.
import fs from 'node:fs';
import { PROVIDER_ID, SPI_WIRE_VERSION, dispatchSpiRequest } from '../lib/spi-provider.mjs';

/** @param {import('../lib/spi-provider-contracts.mjs').Response} payload @returns {void} */
function writeResp(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function main() {
  const raw = fs.readFileSync(0, 'utf8').trim();
  /** @type {unknown} */
  let req;
  try {
    req = JSON.parse(raw || '{}');
  } catch (err) {
    writeResp({
      spi: SPI_WIRE_VERSION,
      id: 'req',
      provider: PROVIDER_ID,
      ok: false,
      error: {
        code: 'INVALID_REQUEST',
        message: err instanceof Error ? err.message : String(err),
        retryable: false,
      },
    });
    return;
  }

  const resp = dispatchSpiRequest(req, { env: process.env });
  writeResp(resp);
}

main();
