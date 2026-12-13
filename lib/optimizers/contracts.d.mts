export interface Section {
  heading: string;
  rawHeading: string;
  rawBlock: string;
  slug: string;
  body: string;
  bytes: number;
  bodyHash: string;
}
export interface WalkOptions { maxFiles?: number }
export interface SourceFile { relPath: string; absPath: string }
export interface SharedSection {
  sharedRuleName: string;
  heading: string;
  sectionBodyHash: string;
  sharedBlock: string;
  mode: string;
  priority: number;
  harnesses: string[] | null;
  sourceFiles: SourceFile[];
}
interface CommandPayloads {
  extract_shared_section:SharedSection;
  normalize_rule_file:{absPath:string};
  remove_canonical_rule:{relPath:string; keptSource?:string};
  dedupe_policy_file:{filePath:string; policyId:string};
  unregister_dead_hub:{hubName:string};
  exclude_hub_rule_in_subscription:{hubName:string; ruleRelInHub:string};
  remove_redundant_hub_include:{hubName:string; includeEntry:string};
  fix_hub_pack_in_include:{hubName:string; includeEntry:string; packName:string; availablePacks:string[]};
  refactor_hub_inheritance:{childHubDir:string; parentHubDir:string; childHubName:string; parentHubName:string};
  clean_hub_pack:{packFile:string; cleanRules:string[]};
  remove_directories:{dirs:string[]};
  remove_files_and_sync:{files:string[]};
  refresh_project_tooling:{refreshEmbeddedSync:boolean; updateConfigVersion:boolean};
  align_project_harnesses:{harnesses:string[]};
}
interface CommandTarget {
  scope:'project'|'global'|'hub';
  repoRoot?:string|null;
  hubDir?:string|null;
  hubName?:string|null;
  touchFiles?:string[];
}
type Commands<T> = {[K in keyof T]:{kind:K; payload:T[K]}}[keyof T];
export type ApplySpec = CommandTarget & (Commands<CommandPayloads> | {
  kind:'migrate_config_v3'|'resync_scope'|'adopt_scope'|'repair_rules_gitignore'|'pull_hub_updates';
  payload?:never;
});
export type ApplyPayload = CommandPayloads[keyof CommandPayloads];
export interface SuggestedPolicy<T extends 'forbidden' | 'prompt'> {
  kind: 'command';
  pattern: string[];
  decision: T;
  justification: string;
}
export type SuggestedArgs =
  | { scope: 'global' | 'project'; repo_path?: string; name?: string }
  | { action: 'add'; hub_name: string; parent_name: string }
  | PolicySuggestion<'forbidden'>
  | { hub_name?: string; repo_path: string; from_repo_rule: string; link_local: boolean };
export interface DomainMetrics {
  policies: { analyzedPolicyCount: number; proseCandidateCount: number };
  hubs: { knownHubCount: number; localHubCount: number; crossHubDuplicatePairs: number; promotionCandidateCount: number };
  rules: { analyzedRuleCount: number; duplicateRuleCount: number; deadGlobCount: number; oversizedAlwaysCount: number };
  storage: { totalBackupsInspected: number; prunableBackupCount: number; orphanedCacheCount: number };
}
export type Grade = 'A' | 'B' | 'C' | 'D' | 'F';
export interface InterviewInput {
  actions?: readonly import('./types.mjs').OptimizationAction[];
  semanticPackets?: readonly import('./types.mjs').SemanticReviewPacket[];
}
export type InterviewCall =
  | { tool: 'hub_subscribe'; arguments: { scope: 'global'; hub_name: string } & (
    { action: 'unsubscribe' } | { packs: string[]; include: string[]; replace: false }
  ) }
  | { tool: 'policy_manage'; arguments: PolicySuggestion<'forbidden' | 'prompt'> };
export interface PolicySuggestion<T extends 'forbidden' | 'prompt'> {
  action: 'upsert';
  scope: 'global' | 'project';
  repo_path?: string;
  id: string;
  rules: SuggestedPolicy<T>[];
}

import type {CanonicalRule,Subscription} from '../config-contracts.mjs';
import type {Plan,GlobalPlan,ResolvedRule} from '../compiler-contracts.mjs';
import type {LoadedPolicy,Decision} from '../policy-contracts.mjs';
import type {LocalManifest} from '../hub-manifest-contracts.mjs';
import type {HubPack} from '../transports/snapshot-contracts.mjs';

export interface Retention {keepBackups?:number;maxAgeDays?:number;minKeep?:number}
export interface Pruning {totalSnapshots:number;pruneDirs:string[];reclaimBytes:number}
export interface Orphans {files:string[];bytes:number}
type Scoped={scope:'global';repoRoot:null}|{scope:'project';repoRoot:string};
export type PolicySet=Scoped & {policies:LoadedPolicy[]};
export type RuleSet=Scoped & {plan:Plan|GlobalPlan;allRules:CanonicalRule[];repoFiles:string[]|null};
export type SubscriptionSet=Scoped & {subs:Subscription[];cfgFile:string};
export interface DecisionEntry {decision:Decision;policyId:string}
export interface SectionHit {rule:ResolvedRule;section:Section}
export interface IndexedPack extends HubPack {absPath:string;relFile:string}
export interface HubInventory {target:{name:string;dir:string};manifest:LocalManifest;rules:CanonicalRule[];packsMap:Map<string,IndexedPack>}

export interface TextIndex {
  words:ReadonlySet<string>;
  shingles:ReadonlySet<string>;
  short:boolean;
}
export interface ComparableRule {rule:CanonicalRule;norm:string;hash:string}

import type {OptimizationAction,OptimizationDomain as Domain,DomainOptimizationResult,SemanticReviewPacket,OptimizerStrategy} from './types.mjs';
import type {ResolvedOptimizationTargets as Targets} from '../registry.mjs';
import type {Sync,Summary} from '../compiler-contracts.mjs';
import type {buildOptimizationQuestions} from './interview.mjs';
export interface AnalysisContext {
  targets:Targets;
  keepBackups:number;
  maxBackupAgeDays:number;
  env:NodeJS.ProcessEnv;
}
export type Strategies=Readonly<Partial<Record<Domain,OptimizerStrategy<AnalysisContext>>>>;
export interface AnalysisOptions {
  domains?:readonly Domain[];
  cwd?:string;
  scope?:'project'|'global'|'both'|'auto';
  repoPath?:string|null;
  repos?:string[];
  directories?:string[];
  hubNames?:string[];
  keepBackups?:number;
  maxBackupAgeDays?:number;
  env?:NodeJS.ProcessEnv;
}
export interface ApplyOptions extends AnalysisOptions {
  actionIds?:string[];
  safeOnly?:boolean;
  dryRun?:boolean;
}
interface Scorecard {overallScore:number;grade:Grade;domains:Partial<Record<Domain,number>>}
type Questions=ReturnType<typeof buildOptimizationQuestions>;
export interface Report {
  ok:boolean;
  pluginVersion:string;
  domains:Domain[];
  targets:Pick<Targets,'mode'|'includeGlobal'|'primaryRepo'|'primaryHub'|'projects'|'warnings'> & {
    hubs:(Pick<Targets['hubs'][number],'name'|'dir'|'remote'|'source'|'existsLocally'> & {subscriberCount:number})[];
    trackedWorkspaceCount:number;
    trackedHubCount:number;
  };
  scorecard:Scorecard;
  summary:{
    totalActions:number;autoFixableCount:number;quickWinCount:number;structuralChoiceCount:number;
    semanticPacketCount:number;questionCount:number;errors:number;warnings:number;info:number;
    totalEstimatedBytesSaved:number;totalEstimatedTokensSaved:number;semanticTokensAtStake:number;
  };
  wizard:{quickWins:OptimizationAction[];structuralChoices:OptimizationAction[];semanticPolish:SemanticReviewPacket[];questions:Questions;recommendedNextStep:string};
  questions:Questions;
  domainResults:Partial<Record<Domain,DomainOptimizationResult>>;
  actions:OptimizationAction[];
  semanticPackets:SemanticReviewPacket[];
}
export interface Execution {scopesToSync:Set<string>;env:NodeJS.ProcessEnv}
export interface Outcome {
  id:string;ok:boolean;kind?:string;error?:string;errors?:string[];skipped?:string;
  targetPath?:string;removed?:string;hubName?:string;excluded?:string;
  changes?:import('../config-contracts.mjs').MigrationChange[];
  removedDirectories?:number;removedFiles?:number;
  adoptedRules?:import('../adopt-contracts.mjs').RuleTarget[];backupId?:string|null;
  pluginVersion?:string;updated?:boolean;harnesses?:string[];packFile?:string;removedInclude?:string;
  movedToPacks?:string;pull?:import('../hub-pull-contracts.mjs').PullResult;remainingRuleCount?:number;
  createdSharedRule?:string;updatedSources?:{relPath:string;action:string}[];
}
interface Backup {scope:string;backupId:string;fileCount:number;repoRoot?:string}
export type Applied={ok:boolean;unknownActionIds:string[]} & (
  {dryRun:boolean;selectedCount:number;selectedActions:OptimizationAction[];beforeScorecard:Scorecard;message:string}|
  {dryRun:false;appliedCount:number;failedCount:number;backups:Backup[];applied:Outcome[];
   syncResults:Record<string,Sync>;audits:Record<string,Summary>;
   delta:{beforeScore:number;afterScore:number;beforeGrade:Grade;afterGrade:Grade;bytesReclaimed:number;
   tokensReclaimed:number;remainingActions:number;remainingSemanticPackets:number}}
);

export interface ExtractionOptions {
  root:string;
  env:NodeJS.ProcessEnv;
  onWrite?:import('../journal-contracts.mjs').WriteObserver;
}
export interface SourceUpdate {relPath:string;action:'removed_empty'|'stripped_section'}
export interface Extraction {createdSharedRule:string;updatedSources:SourceUpdate[]}
