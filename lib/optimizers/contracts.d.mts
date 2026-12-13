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
export type ApplyPayload =
  | SharedSection
  | { absPath: string }
  | { relPath: string; keptSource?: string }
  | { filePath: string; policyId: string }
  | { hubName: string; ruleRelInHub?: string; includeEntry?: string; packName?: string; availablePacks?: string[] }
  | { childHubDir: string; parentHubDir: string; childHubName: string; parentHubName: string }
  | { packFile: string; cleanRules: string[] }
  | { dirs: string[] }
  | { files: string[] }
  | { refreshEmbeddedSync: boolean; updateConfigVersion: boolean }
  | { harnesses: string[] };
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
