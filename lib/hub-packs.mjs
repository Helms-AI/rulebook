import {toPosix} from './config.mjs';

/** @typedef {{extends:readonly string[],rules:readonly string[],policies?:readonly string[]}} Pack */
/** @typedef {ReadonlyMap<string,Pack>} Packs */
/** @typedef {ReadonlyMap<string,{packsMap:Packs}>} Nodes */
/** @typedef {{hubName:string,relPath:string}} Member */
/** @typedef {{hub:string,name:string,finish?:Pack}} Visit */
/** @typedef {(pack:Pack)=>readonly string[]} Selector */

/** @param {string|null|undefined} name @returns {string} */
export function sanitizeHubName(name) {
  const cleaned = String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned) throw new Error('Hub name must contain at least one alphanumeric character');
  return cleaned;
}

/** @type {Selector} */
const rules = pack => pack.rules.map(file => toPosix(file).replace(/^rules\//,''));
/** @type {Selector} */
const policies = pack => (pack.policies ?? []).map(file => {
  const name=toPosix(file).replace(/^policies\//,'');
  return name.endsWith('.json') ? name : name+'.json';
});

// Enter and finish frames avoid recursion depth limits. A shared parent contributes only once.
/**
 * @template T
 * @param {Nodes} nodes
 * @param {Visit} root
 * @param {readonly string[]} stack
 * @param {Selector} select
 * @param {(origin:string,relPath:string)=>T} emit
 * @returns {T[]}
 */
function resolveMembers(nodes,root,stack,select,emit) {
  const active=new Set(stack);
  /** @type {Set<string>} */
  const complete=new Set();
  /** @type {Map<string,T>} */
  const results=new Map();
  const pending=[root];
  for(let frame=pending.pop();frame;frame=pending.pop()){
    const {hub,name,finish}=frame;
    const key=hub ? hub+':'+name : name;
    if(complete.has(key)) continue;
    if(finish){
      for(const path of select(finish)){
        const id=hub+'::'+path;
        if(!results.has(id)) results.set(id,emit(hub,path));
      }
      active.delete(key);
      complete.add(key);
      continue;
    }
    if(active.has(key)) throw new Error('Circular pack inheritance detected: '+[...active,key].join(' -> '));
    const node=nodes.get(hub);
    if(!node) throw new Error(`Unknown hub "${hub}" referenced by pack "${name}"`);
    const pack=node.packsMap.get(name);
    if(!pack) throw new Error(`Unknown hub pack "${name}"`+(hub ? ` in hub "${hub}"` : ''));
    active.add(key);
    pending.push({hub,name,finish:pack});
    for(const ref of [...pack.extends].reverse()){
      const split=ref.indexOf(':');
      if(!hub && split>=0) continue;
      if(split<=0){
        pending.push({hub,name:ref});
        continue;
      }
      const parent=sanitizeHubName(ref.slice(0,split));
      if(!nodes.has(parent)) throw new Error(
        `Pack "${name}" in hub "${hub}" extends "${ref}", but hub "${parent}" is not declared in "${hub}"'s extends (or subscribed hubs)`);
      pending.push({hub:parent,name:ref.slice(split+1).trim()});
    }
  }
  return [...results.values()];
}

/** @param {string} hubName @param {string} relPath @returns {Member} */
function member(hubName,relPath){return {hubName,relPath}}

/** @param {Packs} packsMap @param {string} name @param {readonly string[]} [stack] @returns {string[]} */
export function resolvePackRules(packsMap,name,stack=[]){
  return resolveMembers(new Map([['',{packsMap}]]),{hub:'',name},stack,rules,(_,path)=>path);
}
/** @param {Packs} packsMap @param {string} name @param {readonly string[]} [stack] @returns {string[]} */
export function resolvePackPolicies(packsMap,name,stack=[]){
  return resolveMembers(new Map([['',{packsMap}]]),{hub:'',name},stack,policies,(_,path)=>path);
}
/** @param {Nodes} nodes @param {string} hub @param {string} name @param {readonly string[]} [stack] @returns {Member[]} */
export function resolvePackRulesAcrossGraph(nodes,hub,name,stack=[]){
  return resolveMembers(nodes,{hub,name},stack,rules,member);
}
/** @param {Nodes} nodes @param {string} hub @param {string} name @param {readonly string[]} [stack] @returns {Member[]} */
export function resolvePackPoliciesAcrossGraph(nodes,hub,name,stack=[]){
  return resolveMembers(nodes,{hub,name},stack,policies,member);
}
