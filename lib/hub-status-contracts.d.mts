import type {ResolvedRule,Resolution} from './compiler-contracts.mjs';
import type {Subscription,HubLock} from './config-contracts.mjs';
import type {HubList} from './hub-target-contracts.mjs';
import type {detectActiveHarnesses} from './spi-discovery.mjs';
import type {readLastNotice} from './adopt.mjs';

type Scope='global'|'project';
export interface ExplainOptions {
  scope?:Scope;
  env?:NodeJS.ProcessEnv;
  repoRoot?:string|null;
  ruleFilter?:string|null;
}
export interface EffectiveRule extends Pick<ResolvedRule,'relPath'|'sourcePath'|'slug'|'explicitId'|'originHub'|'viaHubs'|'locked'|'bytes'|'lines'|'overriddenRules'> {
  layerRank:number|'local';
  mode:ResolvedRule['frontmatter']['mode'];
  description:string;
  paths:readonly string[];
  priority:number;
  projections:string[];
}
interface BudgetSummary {
  agentsMdBytes:number;
  agentsMdLines:number;
  agentsMdEstimatedTokens:number;
  caps:{
    antigravityPerFileBytes:number;
    codexCombinedBytes:number;
    claudeRecommendedLines:number;
    antigravityAlwaysTokens:number;
  };
}
export interface Explanation extends Omit<Resolution,'validRules'> {
  ok:boolean;
  scope:Scope;
  repoRoot?:string;
  globalHome?:string;
  configVersion:number;
  needsMigration:boolean;
  subscribedHubs:Subscription[];
  hubGraph:HubLock['hubs'];
  effectiveRuleCount:number;
  effectiveRules:EffectiveRule[];
  budgetSummary:BudgetSummary;
}
interface CommonStatus {
  configPath:string;
  configVersion:number;
  needsMigration:boolean;
  initialized:boolean;
  initializedAt:string|null;
  ruleCount:number;
  inSync:boolean;
  hubs:Subscription[];
  resolvedHubOrder:string[];
  hubInSync:boolean|null|undefined;
  hubError:string|null|undefined;
  lastNotice:ReturnType<typeof readLastNotice>;
}
interface GlobalStatus extends CommonStatus {
  home:string;
  installed:boolean;
  harnesses:'auto'|string[];
  rootFileMode:string;
}
interface ProjectStatus extends CommonStatus {
  repoRoot:string;
  pluginVersion:string|null;
  harnesses:string[];
  agentsMdMode:string;
  localRuleCount:number;
  hubRuleCount:number;
}
type Discovery=ReturnType<typeof detectActiveHarnesses>;
interface HarnessDiscovery extends Pick<Discovery,'contract'|'provider'|'tier'|'transport'|'providerAvailable'|'updatedAt'|'candidates'> {
  globalDetected:Discovery['harnesses'];
  projectDetected:Discovery['harnesses']|null;
}
export interface Status {
  ok:true;
  pluginVersion:string;
  pluginRoot:string;
  spi:{harnessDiscovery:HarnessDiscovery};
  global:GlobalStatus;
  project:ProjectStatus|null;
  hubs:HubList;
}
