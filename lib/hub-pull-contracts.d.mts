import type {Sync,GlobalSync,Summary,Finding,Budgets} from './compiler-contracts.mjs';
import type {LockedHub} from './config-contracts.mjs';
import type {HubNode} from './hub-graph-contracts.mjs';
import type {Failure} from './hub-target-contracts.mjs';
import type {HubDiff} from './hub-materialization-contracts.mjs';

export type Scope='global'|'project';
export interface PullOptions {
  repoRoot?:string|null;
  scope?:Scope;
  env?:NodeJS.ProcessEnv;
  check?:boolean;
  force?:boolean;
  fetch?:boolean;
}
export type HubReport=LockedHub & Pick<HubNode,'sourceType'|'transport'>;
interface MigrationRequired {
  ok:false;
  scope:Scope;
  hubEnabled:true;
  inSync:false;
  errors:string[];
  resolvedOrder?:never;
}
interface PullBase extends Pick<HubDiff,'added'|'updated'|'unchanged'|'pruned'|'conflicts'> {
  scope:Scope;
  hubEnabled:boolean;
  resolvedOrder:string[];
  warnings:string[];
}
interface PullConflict extends PullBase {
  ok:false;
  inSync:false;
  errors:string[];
  lockedTampered?:string[];
}
interface NoSubscriptions extends PullBase {
  ok:true;
  hubEnabled:false;
  inSync:true;
  message:string;
  hubs:Record<string,HubReport>;
  errors?:never;
}
interface Pulled extends PullBase {
  ok:boolean;
  hubName:string|null;
  hubs:Record<string,HubReport>;
  inSync:boolean;
  check:boolean;
  errors:string[];
  sync:Sync|GlobalSync|null;
}
export type PullResult=(Failure & {errors?:never;resolvedOrder?:never;inSync?:never})|MigrationRequired|PullConflict|NoSubscriptions|Pulled;

export interface AuditOptions { env?:NodeJS.ProcessEnv }
export interface AuditPaths {configFile:string;lockFile:string;syncCmd:string}
export interface FileEntry {full:string;isSymlink:boolean;name:string}
export interface ProjectAudit {
  ok:boolean;
  repoRoot:string;
  initialized:boolean;
  ruleCount:number;
  inSync:boolean;
  summary:Summary;
  resolvedHubOrder:string[];
  budgetByOrigin:Budgets;
  budgets:{
    agentsMd:{bytes:number;lines:number;estimatedTokens:number;antigravityCapBytes:number;claudeRecommendedLines:number};
    codexCombinedAgentsMd:{bytes:number;nestedFiles:string[];capBytes:number};
    antigravityAlwaysOn:{bytes:number;estimatedTokens:number;capTokens:number};
  };
  findings:Finding[];
}
export interface HubRecords {
  nextHubsRecord:Record<string,LockedHub>;
  reports:Map<string,HubReport>;
}

// Internal capability supplied by local writers, never deserialized from command options.
export interface Promotion {
  source:string;
  original:string;
  target:string;
  content:string;
}
