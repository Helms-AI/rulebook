import type {ResolveContext} from './hub-resolution-contracts.mjs';
import type {HubManifest,HubPack,SnapshotRule,SnapshotPolicy} from './transports/snapshot-contracts.mjs';
import type {HubTransportId} from './transports/types.mjs';
import type {MaterializedFile} from './hub-materialization-contracts.mjs';

export interface Selection {
  name?:string;
  remote?:string;
  ref?:string;
  path?:string;
  _absPath?:string;
  transport?:string;
  enabled?:boolean;
  hasExplicitSelection?:boolean;
  packs?:readonly string[];
  include?:readonly string[];
  exclude?:readonly string[];
}
export interface GraphOptions extends ResolveContext {
  subscriptions?:readonly Selection[];
  allowGlobalLockedExcludes?:boolean;
}
export interface HubNode {
  name:string;
  dir:string;
  remote:string|null;
  ref:string|null;
  requestedRef:string|null;
  requestedRefBy:string;
  commit:string|null;
  sourceType:'stream'|'local'|'cache';
  transport:HubTransportId;
  manifest:HubManifest;
  direct:boolean;
  via:Set<string>;
  parents:string[];
  packsMap:Map<string,HubPack>;
  rulesByRel:Map<string,SnapshotRule>;
  policiesByRel:Map<string,SnapshotPolicy>;
  requestedPacks:Set<string>;
  requiredPacks:Set<string>;
  requestedInclude:Set<string>;
  requestedExclude:Set<string>;
}
export interface Edge {
  node:HubNode;
  hubName:string;
  viaHub:string|null;
  isDirect:boolean;
  packs:string[];
  include:string[];
  exclude:string[];
}
export interface HubGraph {
  ok:boolean;
  errors:string[];
  warnings:string[];
  resolvedOrder:string[];
  nodes:Map<string,HubNode>;
  desiredFiles:Map<string,MaterializedFile>;
}

export interface TraversalFrame {
  spec:Selection;
  viaHub:string|null;
  relativeBaseDir:string|null;
  finish?:HubNode;
}
