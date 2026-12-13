/** @import { Binding, Transports } from './spi-directory-contracts.mjs' */

/** @param {unknown} value @returns {value is object} */
function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value @param {string} key @returns {unknown} */
function field(value, key) {
  return object(value) ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
}

/** @param {unknown} input @returns {input is string[]} */
function strings(input) {
  return Array.isArray(input) && input.every(value => typeof value === 'string');
}

/** @param {unknown} value @param {string[]} keys @returns {boolean} */
function optionalStrings(value, keys) {
  return keys.every(key => field(value, key) === undefined || typeof field(value, key) === 'string');
}

/** @param {unknown} value @returns {value is Binding} */
function binding(value) {
  return object(value) && optionalStrings(value, ['provider', 'contractRange']) &&
    ['preferred','order','disabled'].every(key => field(value,key) === undefined || strings(field(value,key)));
}

/** @param {unknown} document @param {'bindings'|'contracts'} key @param {string} id @returns {Binding | null} */
export function readBinding(document, key, id) {
  const value = field(field(document, key), id);
  return binding(value) ? value : null;
}

/** @param {unknown} value @returns {value is import('./spi-directory-contracts.mjs').DiscoveryResult} */
export function discoveryResult(value) {
  if (!object(value) || (field(value, 'updatedAt') !== null && !optionalStrings(value, ['updatedAt']))) return false;
  const ids = field(value, 'detectedIds');
  const homes = field(value, 'homes');
  const records = field(value, 'harnesses');
  return (ids === undefined || strings(ids)) &&
    (homes === undefined || (object(homes) && Object.values(homes).every(home => typeof home === 'string'))) &&
    (records === undefined || (object(records) && Object.values(records).every(entry =>
      object(entry) && optionalStrings(entry, ['adapter','rulebookAdapter','configDir']))));
}

/** @param {unknown} value @returns {value is import('./spi-directory-contracts.mjs').DiscoveryStatic} */
function staticData(value) {
  return object(value) && ['detect','resolve-homes'].every(key => field(value,key) === undefined || discoveryResult(field(value,key)));
}

/** @param {unknown} value @returns {value is Transports} */
function transports(value) {
  if (!object(value)) return false;
  const state = field(value, 'state');
  const data = field(value, 'static');
  const exec = field(value, 'exec');
  if (state !== undefined && (!object(state) || !optionalStrings(state, ['registryFile','workspacesDir']))) return false;
  if (data !== undefined && !staticData(data)) return false;
  if (exec === undefined) return true;
  const env = field(exec,'env');
  const args = field(exec,'args');
  const timeout = field(exec,'timeoutMs');
  return object(exec) && optionalStrings(exec, ['command']) && (args === undefined || strings(args)) &&
    (timeout === undefined || typeof timeout === 'number') &&
    (env === undefined || (object(env) && Object.values(env).every(item => typeof item === 'string')));
}

/** @param {unknown} value @returns {value is import('./spi-directory-contracts.mjs').Descriptor} */
export function descriptor(value) {
  if (!transports(value)) return false;
  const features = field(value,'features');
  const routes = field(value,'opRouting');
  const nested = field(value,'transports');
  const enabled = field(value,'enabled');
  const priority = field(value,'priority');
  return typeof field(value,'id') === 'string' && typeof field(value,'contract') === 'string' &&
    typeof field(value,'transport') === 'string' && optionalStrings(value,['stage','contractVersion']) &&
    (enabled === undefined || typeof enabled === 'boolean') && (priority === undefined || typeof priority === 'number') &&
    (features === undefined || strings(features)) && (nested === undefined || transports(nested)) &&
    (routes === undefined || (object(routes) && Object.values(routes).every(strings)));
}
