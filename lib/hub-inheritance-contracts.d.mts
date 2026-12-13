import type {SavedManifest,SavedParent} from './hub-manifest-contracts.mjs';
import type {CommitResult,Failure} from './hub-target-contracts.mjs';
import type {HubWriteResult,HubTransportId} from './transports/types.mjs';

interface WriteOptions {commit?:boolean;commitMessage?:string|null;env?:NodeJS.ProcessEnv}
export interface InitOptions extends WriteOptions {
  name?:string|null;
  description?:string;
  remote?:string|null;
  defaultBranch?:string;
  extendsHubs?:readonly (string|SavedParent)[];
  requiredPacks?:readonly string[];
  gitInit?:boolean;
  register?:boolean;
  setDefault?:boolean;
}
interface HubChange {
  ok:true;
  hubName:string;
  hubDir:string;
  manifest:SavedManifest;
  commit:CommitResult;
}
export interface Initialized extends HubChange {
  didGitInit:boolean;
  createdStarter:boolean;
  registered:boolean;
  isDefaultHub:boolean;
}
export interface ConfigureOptions extends WriteOptions {
  action?:'add'|'remove'|'upsert'|'set-required-packs';
  parentName?:string|null;
  remote?:string|null;
  parentPath?:string|null;
  ref?:string|null;
  packs?:readonly string[];
  include?:readonly string[];
  exclude?:readonly string[];
  requiredPacks?:readonly string[];
}
export type Configured=Failure|HubChange|(HubChange & {transport:HubTransportId;streamedWrite:true;commit:{url:HubWriteResult['url']}});
export interface RefactorOptions extends WriteOptions {
  onWrite?:import('./journal-contracts.mjs').WriteObserver;
  childHubDir:string;
  parentHubDir:string;
  parentName?:string|null;
  parentRemote?:string|null;
  dryRun?:boolean;
}
export interface PackUpdate {extends:string[];rules:string[]}
interface Refactor {
  ok:true;
  childHub:string;
  parentHub:string;
  parentRemote:string|null;
}
export type Refactored=Failure|(Refactor & (
  {dryRun:true;wouldRemoveIdenticalRules:string[];wouldStampOverrides:string[];packUpdates:Record<string,PackUpdate>}|
  {dryRun:false;removedIdenticalRules:string[];stampedOverrides:string[];remainingChildRuleCount:number;commit:CommitResult}
));
