import {MessageChannel,receiveMessageOnPort} from 'node:worker_threads';
/** @import {Worker} from 'node:worker_threads' */
/** @import {Work,Request,WorkerReply} from './provider-contracts.mjs' */
/** @import {Decoder} from '../config-contracts.mjs' */

/** @param {unknown} value @returns {value is import('./provider-contracts.mjs').FetchResult} */
export function isFetchResult(value) {
  if (!value || typeof value !== 'object') return false;
  const item = 'notModified' in value && value.notModified === true && 'snapshot' in value ? value.snapshot : value;
  return !!item && typeof item === 'object' && 'schemaVersion' in item && item.schemaVersion === 1 &&
    'virtualUri' in item && typeof item.virtualUri === 'string' &&
    'rulesByRel' in item && item.rulesByRel instanceof Map &&
    'policiesByRel' in item && item.policiesByRel instanceof Map &&
    'packsMap' in item && item.packsMap instanceof Map;
}

/** @param {unknown} value @returns {value is import('./types.mjs').HubWriteResult} */
export function isWriteResult(value) {
  return !!value && typeof value === 'object' &&
    'ok' in value && typeof value.ok === 'boolean' &&
    'transport' in value && typeof value.transport === 'string' &&
    'revision' in value && (value.revision === null || typeof value.revision === 'string');
}

/** @template T @param {unknown} message @param {Decoder<T>} check @returns {WorkerReply<T>} */
export function decodeReply(message, check) {
  if (message && typeof message === 'object' && 'ok' in message) {
    if (message.ok === true && 'result' in message && check(message.result)) return {ok:true,result:message.result};
    if (message.ok === false && 'error' in message && typeof message.error === 'string') return {ok:false,error:message.error};
  }
  return {ok:false,error:'Invalid hub transport worker reply'};
}

// Each request owns a private return channel. A late reply cannot satisfy a later request.
/**
 * @template T
 * @param {Worker} worker
 * @param {Work} work
 * @param {number} timeoutMs
 * @param {Decoder<T>} check
 * @returns {WorkerReply<T>}
 */
export function exchange(worker, work, timeoutMs, check) {
  const {port1,port2} = new MessageChannel();
  const signalBuf = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  /** @type {Request} */
  const request = {...work,signalBuf,replyPort:port2};
  try {
    worker.postMessage(request,[port2]);
    const status = Atomics.wait(new Int32Array(signalBuf),0,0,timeoutMs);
    const packet = receiveMessageOnPort(port1);
    if (status === 'timed-out' && !packet) {
      const operation = work.action === 'fetch' ? 'streaming hub' : 'pushing changes to';
      return {ok:false,error:`Timed out after ${timeoutMs}ms ${operation} "${work.locator.canonical}"`};
    }
    return decodeReply(packet?.message,check);
  } finally {
    port1.close();
    port2.close();
  }
}
