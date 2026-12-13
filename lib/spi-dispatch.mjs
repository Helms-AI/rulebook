// @ts-check
/** @import {ProviderBinding, SpiDispatch, SpiFailure, SpiParameters, SpiContext, SpiReceipt} from './spi-contracts.mts' */

export const PROVIDER_ID = 'rulebook';
export const SPI_WIRE_VERSION = '0.2';

/** @param {SpiFailure['error']['code']} code @param {string} message @returns {SpiFailure} */
export function spiError(code, message, retryable = false) {
  return { ok: false, error: { code, message, retryable } };
}

/** @param {unknown} value @returns {value is {[key: string]: unknown}} */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} input @returns {input is SpiParameters} */
function validParams(input) {
  if (!isObject(input)) return false;
  for (const field of ['repoRoot', 'harness', 'scope']) {
    if (input[field] != null && typeof input[field] !== 'string') return false;
  }
  for (const field of ['checkOnly', 'fetch', 'dryRun']) {
    if (field in input && typeof input[field] !== 'boolean') return false;
  }
  for (const field of ['source', 'ruleId']) {
    if (field in input && typeof input[field] !== 'string') return false;
  }
  const rules = input['rules'];
  if ('rules' in input && (!Array.isArray(rules) || !rules.every((rule) => typeof rule === 'string'))) return false;
  return input['maxTokens'] == null || Number.isInteger(input['maxTokens']);
}

/** @param {unknown} input @returns {input is SpiContext} */
function validContext(input) {
  return isObject(input) && (!('workspace' in input) || typeof input['workspace'] === 'string');
}

/**
 * Snapshot the provider table so registration cannot change an active dispatcher.
 * @template T
 * @param {readonly ProviderBinding<T>[]} bindings
 * @param {string} version
 * @returns {SpiDispatch<T>}
 */
export function createSpiDispatcher(bindings, version) {
  /** @type {Map<string, ProviderBinding<T>>} */
  const providers = new Map();
  for (const binding of bindings) {
    if (providers.has(binding.contract)) throw new Error('Duplicate SPI binding: ' + binding.contract);
    providers.set(binding.contract, { ...binding, operations: new Map(binding.operations) });
  }
  return (request, env) => {
    const id = isObject(request) && typeof request['id'] === 'string' && request['id'].trim() ? request['id'] : 'req';
    /** @type {SpiReceipt} */
    const receipt = { spi: SPI_WIRE_VERSION, provider: PROVIDER_ID, id };
    if (!isObject(request)) {
      return { ...receipt, ...spiError('INVALID_REQUEST', 'Request envelope must be a JSON object') };
    }
    const contract = typeof request['contract'] === 'string' ? request['contract'] : 'rulebook-engine@0.1';
    const binding = providers.get(contract);
    const suppliedVersion = request['contractVersion'];
    const contractVersion = binding?.version ?? (typeof suppliedVersion === 'string' ? suppliedVersion : null);
    const envelope = { ...receipt, contract, ...(contractVersion ? { contractVersion } : {}), metadata: { version } };
    const op = typeof request['op'] === 'string' ? request['op'] : '';
    if (op === 'spi.ping') return { ...envelope, ok: true, result: { pong: true } };
    if (!binding) return { ...envelope, ...spiError('UNSUPPORTED_OP', `Unsupported contract "${contract}"`) };
    const handler = binding.operations.get(op);
    if (!handler) return { ...envelope, ...spiError('UNSUPPORTED_OP', `Unsupported operation "${op}" for ${contract}`) };
    const params = request['params'] ?? {};
    const context = request['context'] ?? {};
    if (!validParams(params) || !validContext(context)) {
      return { ...envelope, ...spiError('INVALID_PARAMS', 'Invalid SPI operation parameters or context') };
    }
    try {
      const result = handler(params, context, env);
      return { ...envelope, ...result };
    } catch (err) {
      return { ...envelope, ...spiError('INTERNAL', err instanceof Error ? err.message : String(err)) };
    }
  };
}
