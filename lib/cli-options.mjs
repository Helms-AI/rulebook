/** @import {Spec,Parsed} from './cli-contracts.mjs' */

export const standard=/** @type {const} */ ({
  'apply':'switch','auto':'switch','body-stdin':'switch','check':'switch',
  'dry-run':'switch','embed-sync':'switch','fetch':'switch','force':'switch',
  'from-event':'switch','from-global':'switch','from-spi-event':'switch','global':'switch',
  'help':'switch','json':'switch','link-local':'switch','locked':'switch',
  'no-codex-index':'switch','no-commit':'switch','no-embed-sync':'switch','no-git-init':'switch',
  'no-hot-reload':'switch','no-link-global':'switch','no-open':'switch','no-policies':'switch',
  'no-pull':'switch','no-register':'switch','no-sync':'switch','remove':'switch',
  'remove-legacy':'switch','replace':'switch','safe-only':'switch','set-default':'switch',
  'staged':'switch',
  'action':'text','after':'text','agents-md-mode':'text','backup-id':'text',
  'before':'text','body':'text','claude-manual':'text','claude-on-demand':'text',
  'command':'text','commit-message':'text','conflicts-with':'text','default-branch':'text',
  'description':'text','dir':'text','directory':'text','domain':'text',
  'expires-at':'text','from-policy':'text','from-repo-rule':'text','harnesses':'text',
  'hub':'text','hub-path':'text','id':'text','keep-backups':'text',
  'limit':'text','max-age-days':'text','mode':'text','name':'text',
  'order':'text','overrides':'text','owner':'text','pack-description':'text',
  'packs':'text','parent':'text','parent-path':'text','personal-hub':'text',
  'personal-packs':'text','personal-remote':'text','policy-ids':'text','port':'text',
  'position':'text','priority':'text','provider':'text','rationale':'text',
  'ref':'text','remote':'text','repo':'text','required-packs':'text',
  'requires':'text','review-after':'text','rule':'text','scope':'text',
  'status':'text','supersedes':'text','tab':'text','task':'text',
  'topic':'text','transport':'text','uri':'text','url':'text',
  'path':'list','harness':'list','pack':'list','include':'list',
  'exclude':'list','extends':'list','pack-extends':'list','required-pack':'list',
  'file':'list',
});
export const optimization=/** @type {const} */ ({
  ...standard,repo:'list',directory:'list',dir:'list',hub:'list',action:'list',domain:'list',
});

/** @template {Spec} S
 * @overload
 * @param {readonly string[]} argv
 * @param {S} spec
 * @returns {Parsed<S>}
 */
/** @param {readonly string[]} argv @param {Spec} spec @returns {import('./cli-contracts.mjs').ParsedValues} */
export function parseFlags(argv,spec) {
  const positionals=[];
  /** @type {Map<string,string|boolean|string[]>} */
  const options=new Map();
  const tokens=argv.values();
  for(const token of tokens){
    if(token==='--'){
      positionals.push(...tokens);
      break;
    }
    if(!token.startsWith('--')){
      positionals.push(token);
      continue;
    }
    const eq=token.indexOf('=');
    const key=token.slice(2,eq<0?undefined:eq);
    if(!Object.hasOwn(spec,key)) continue;
    const kind=spec[key];
    if(kind==='switch'){
      const state=eq<0?'true':token.slice(eq+1);
      if(!['true','false','1','0',''].includes(state)) throw new Error('Expected a boolean for --'+key);
      options.set(key,state==='true' || state==='1');
      continue;
    }
    const value=eq<0?tokens.next().value:token.slice(eq+1);
    if(value===undefined || (eq<0 && value.startsWith('--'))) throw new Error('Expected a value for --'+key);
    if(kind==='list'){
      const values=options.get(key);
      if(Array.isArray(values)) values.push(value);
      else options.set(key,[value]);
    }else options.set(key,value);
  }
  const flags=Object.fromEntries(options);
  return {positionals,flags};
}

/** @param {string|string[]|undefined} value @returns {string[]|undefined} */
export function splitCsv(value){
  if(!value) return undefined;
  return [value].flat().flatMap(item=>item.split(',')).map(item=>item.trim()).filter(Boolean);
}

/** Omit absent optional fields without dropping false, null, zero or empty lists.
 * @template {object} T
 * @overload
 * @param {T} input
 * @returns {import('./cli-contracts.mjs').Defined<T>}
 */
/** @param {object} input @returns {object} */
export function defined(input){
  return Object.fromEntries(Object.entries(input).filter(([,value])=>value!==undefined));
}
