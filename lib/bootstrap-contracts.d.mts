import type {AutoInit} from './config-contracts.mjs';
import type {Adoption,Absorption,Scope} from './adopt-contracts.mjs';
import type {Subscribed} from './spi-registration-contracts.mjs';
import type {SubscriptionResult} from './hub-subscription-contracts.mjs';

export interface BootstrapOptions {
  scope?:Scope|'both';
  repoRoot?:string|null;
  auto?:boolean;
  dryRun?:boolean;
  embedSync?:boolean;
  personalRemote?:string|null;
  personalHubName?:string|null;
  personalPacks?:readonly string[]|null;
  env?:NodeJS.ProcessEnv;
}
export interface Preferences {autoInit?:Partial<AutoInit>}
export type Eligibility={eligible:true;reason:null}|{eligible:false;reason:string};
type Existing<T extends Scope>={ok:true;scope:T;alreadyInitialized:true};
export type GlobalResult=Adoption|Absorption|Existing<'global'>;
export type ProjectResult=Adoption|Absorption|(Existing<'project'> & {repoRoot:string})|
  {ok:true;skipped:true;repoRoot:string;reason:string}|{ok:false;needsMigration:true;repoRoot:string};
export type BootstrapResult={ok:true;skipped:true;reason:string;notices:string[]}|{
  ok:boolean;
  auto:boolean;
  dryRun:boolean;
  globalHome:string;
  global:GlobalResult|null;
  personalHub?:SubscriptionResult;
  project:ProjectResult|null;
  subscriber:Subscribed|null;
  notices:string[];
  notification:string|null;
};
