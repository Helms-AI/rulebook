import {configShape,configText} from './config-decode.mjs';
import {evaluateCommandAgainstPolicies,evaluateNetworkAgainstPolicies,evaluateFileWriteAgainstPolicies,loadEffectivePolicies} from './policy.mjs';
import {spiError} from './spi-dispatch.mjs';
/** @import {WireRequest,WireReply,WireParams} from './guard-contracts.mjs' */
/** @import {Decoder} from './config-contracts.mjs' */

/** @type {Decoder<WireRequest>} */
const request=configShape({
  id:configText,op:configText,
  context:configShape({workspace:value=>value===null || configText(value)}),
  params:configShape({}),
});
/** @type {Decoder<WireParams>} */
const validParams=configShape({command:configText,path:configText,url:configText,cwd:configText,harness:configText,method:configText});

/** @param {string} raw @param {NodeJS.ProcessEnv} [env] @returns {WireReply} */
export function evaluateGuardRequest(raw,env=process.env){
  /** @type {unknown} */
  let input;
  try {
    input=JSON.parse(raw || '{}');
  } catch(error){
    return {id:'req',...spiError('INVALID_REQUEST',String(error))};
  }
  if(!request(input)) return {id:'req',...spiError('INVALID_REQUEST','Invalid policy guard request')};
  const id=input.id || 'req';
  const params=input.params ?? {};
  const op=input.op ?? '';
  if(op==='spi.ping') return {id,ok:true,result:{pong:true}};
  if(!validParams(params)) return {id,...spiError('INVALID_PARAMS','Invalid policy guard parameters')};
  const repoRoot=params.cwd || input.context?.workspace || null;

  try {
    const operation=guardOperation(op,params);
    if(!operation.ok) return {id,...operation};
    const loaded=loadEffectivePolicies({repoRoot,env});
    if(loaded.errors.length) return {id,...spiError('INTERNAL',loaded.errors.join('; '))};
    const {value,reason,ruleId,kind}=operation.result;
    const result=kind==='command' ? evaluateCommandAgainstPolicies(value,loaded.policies)
      : kind==='url' ? evaluateNetworkAgainstPolicies(value,loaded.policies)
      : evaluateFileWriteAgainstPolicies(value,loaded.policies,{repoRoot});
    const match=result.matches.find(item=>item.decision===result.decision) ?? result.matches[0];
    const decision=result.decision;
    return {id,ok:true,result:{
      decision:decision==='forbidden'||decision==='deny'?'deny':decision==='prompt'?'ask':'allow',
      reason:match?.justification || reason,
      ruleId:match?.policyId || ruleId,
      provider:'rulebook-execpolicy',failClosed:true,
    }};
  } catch(error){
    return {id,...spiError('INTERNAL',String(error))};
  }
}

/** @param {string} op @param {WireParams} params @returns {import('./spi-contracts.mjs').SpiOutcome<import('./guard-contracts.mjs').Operation>} */
function guardOperation(op,params){
  switch(op){
    case 'evaluate-command':
      if(typeof params.command!=='string') return spiError('INVALID_PARAMS','Missing string param "command"');
      return {ok:true,result:{kind:'command',value:params.command,reason:'Allowed by Rulebook policy engine.',ruleId:'rulebook-execpolicy-allow'}};
    case 'evaluate-network':
      if(!params.url?.trim()) return spiError('INVALID_PARAMS','Missing string param "url"');
      return {ok:true,result:{kind:'url',value:params.url,reason:'Allowed by Rulebook network policy engine.',ruleId:'rulebook-execpolicy-network-allow'}};
    case 'evaluate-file-write':
      if(!params.path?.trim()) return spiError('INVALID_PARAMS','Missing string param "path"');
      return {ok:true,result:{kind:'path',value:params.path,reason:'Allowed by Rulebook file-write policy guard.',ruleId:'rulebook-file-write-clean'}};
    default:
      return spiError('UNSUPPORTED_OP','Unsupported op "'+op+'"');
  }
}
