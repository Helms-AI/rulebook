import type {Upsert,Diagnostics} from './compiler-contracts.mjs';
import type {Policy,Rule} from './policy-contracts.mjs';
import type {SubscriptionResult} from './hub-subscription-contracts.mjs';
import type {CommitResult,Failure} from './hub-target-contracts.mjs';
import type {HubTransportId,HubWriteResult} from './transports/types.mjs';
import type {YamlValue} from './frontmatter-contracts.mjs';

interface Options {env?:NodeJS.ProcessEnv;dryRun?:boolean}
interface Write extends Options {commit?:boolean;pack?:string|null}
interface Store extends Write {
  commitMessage?:string|null;
  fromRepoRoot?:string|null;
  linkLocal?:boolean;
  packDescription?:string;
  packExtends?:string[]|null;
}
export interface StoreRule extends Store,Partial<Upsert> {fromRepoRule?:string|null}
export interface StorePolicy extends Store {
  id?:string;
  description?:string;
  locked?:boolean;
  harnesses?:string[]|null;
  rules?:Rule[];
  fromScope?:'global'|'project';
  fromPolicyId?:string|null;
}
interface Target {
  hubName:string;
  hubDir?:string;
  targetPath:string;
  pack:string|null;
  transport?:HubTransportId;
}
type Preview=Target & {ok:true;dryRun:true;action:'create'|'update'};
type StreamCommit={committed:true;commit:string|null;message?:string;url:HubWriteResult['url']};
type Applied=Target & {
  ok:true;
  action:'created'|'updated';
  hubDir:string;
  streamedWrite?:true;
  locked:boolean;
  commit:CommitResult|StreamCommit;
  linkedLocal:SubscriptionResult|null;
};
type Invalid=Failure|({ok:false}&Diagnostics);
interface RuleFields {locked:boolean;overrides:YamlValue}
export type RuleResult=Invalid|(RuleFields & (
  (Preview & {wouldCommit:boolean;wouldLinkLocal:boolean})|(Applied & {relPath:string})
));
export type PolicyResult=Invalid|(Preview & {policy:Policy})|(Applied & {policyId:string});
export interface ExportOptions extends Write {
  name?:string|null;
  description?:string;
  remote?:string|null;
  transport?:string|null;
  defaultBranch?:string;
  includePolicies?:boolean;
  policyIds?:string[]|null;
  linkGlobal?:boolean;
}
interface ExportBase {hubName:string;pack:string;transport?:HubTransportId|'local'}
interface ExportPreview extends ExportBase {
  ok:true;
  dryRun:true;
  hubDir:string|null;
  remote:string|null;
  plannedRuleCount:number;
  plannedPolicyCount:number;
  plannedRules:{from:string;to:string;mode:YamlValue;harnesses:YamlValue;bytes:number}[];
  plannedPolicies:{from:string;to:string;ruleCount:number}[];
  wouldLinkGlobal:boolean;
}
interface ExportApplied extends ExportBase {
  ok:boolean;
  dryRun:false;
  hubDir:string;
  streamedWrite?:true;
  exportedRules:string[];
  exportedPolicies:string[];
  commit:CommitResult|StreamCommit;
  backupId:string|null;
  linkedGlobal:SubscriptionResult|null;
}
export type ExportResult=Failure|ExportPreview|ExportApplied;
export interface PushOptions extends Options {remoteName?:string;branch?:string|null;setUpstream?:boolean}
interface Destination {hubDir:string;remote:string;branch:string}
export type PushResult=Failure|(Destination & Failure)|
  {ok:true;alreadyPushed:true;streamedWrite:true;hubDir:string;message:string}|
  (Destination & {ok:true;commit:string|null}&({dryRun:true;command:string}|{dryRun:false}));
type ParsedFields=import('./frontmatter-contracts.mjs').ParsedFields;
export type MutableFields={-readonly [K in keyof ParsedFields]:ParsedFields[K]};
