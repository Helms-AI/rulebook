export type DashboardTabId = "network" | "hubs" | "rules" | "workspaces";

export type NodeKind = "hub" | "pack" | "rule" | "policy" | "scope" | "harness";
export type EdgeKind =
  | "hub-extends"
  | "contains-pack"
  | "pack-extends"
  | "pack-rule"
  | "pack-policy"
  | "subscribes"
  | "overrides"
  | "local-rule"
  | "local-policy"
  | "projects-to";

export interface HubExtendView {
  readonly name: string;
  readonly remote?: string | undefined;
  readonly ref?: string | undefined;
  readonly packs?: readonly string[] | undefined;
}

export interface PackView {
  readonly id: string;
  readonly hubName: string;
  readonly name: string;
  readonly description: string;
  readonly required: boolean;
  readonly isDefault: boolean;
  readonly extends: readonly string[];
  readonly directRules: readonly string[];
  readonly resolvedRules: readonly string[];
  readonly directPolicies: readonly string[];
  readonly resolvedPolicies: readonly string[];
}

export interface RuleView {
  readonly id: string;
  readonly originKind: "hub" | "global-local" | "project-local";
  readonly originName: string;
  readonly org: string;
  readonly relPath: string;
  readonly sourceUri: string;
  readonly mode: string;
  readonly locked: boolean;
  readonly overrides: string | null;
  readonly paths: readonly string[];
  readonly harnesses: readonly string[] | null;
  readonly priority: number;
  readonly description: string;
  readonly bytes: number;
  readonly lines: number;
  readonly estimatedTokens: number;
  readonly body: string;
  readonly frontmatter: import('./frontmatter-contracts.mjs').ParsedFields;
}

export interface PolicyGuardEntry {
  readonly kind?: string | undefined;
  readonly pattern?: readonly (string | readonly string[])[] | string | undefined;
  readonly host?: string | undefined;
  readonly protocol?: string | undefined;
  readonly decision?: string | undefined;
  readonly justification?: string | undefined;
}

export interface PolicyView {
  readonly id: string;
  readonly policyId: string;
  readonly originKind: "hub" | "global-local" | "project-local";
  readonly originName: string;
  readonly org: string;
  readonly relPath: string;
  readonly sourceUri: string;
  readonly description: string;
  readonly locked: boolean;
  readonly ruleCount: number;
  readonly bytes: number;
  readonly rules: readonly PolicyGuardEntry[];
}

export interface HubSubscriptionView {
  readonly enabled?: boolean | undefined;
  readonly name?: string | undefined;
  readonly remote?: string | undefined;
  readonly packs?: readonly string[] | undefined;
  readonly include?: readonly string[] | undefined;
  readonly exclude?: readonly string[] | undefined;
}

export interface HubView {
  readonly id: string;
  readonly name: string;
  readonly org: string;
  readonly isDefault: boolean;
  readonly path: string | null;
  readonly remote: string | null;
  readonly transport: string;
  readonly existsLocally: boolean;
  readonly commit: string | null;
  readonly ok: boolean;
  readonly error: string | null;
  readonly description: string;
  readonly defaultPacks: readonly string[];
  readonly requiredPacks: readonly string[];
  readonly extends: readonly HubExtendView[];
  readonly packCount: number;
  readonly ruleCount: number;
  readonly policyCount: number;
  readonly packs: readonly PackView[];
  readonly rules: readonly RuleView[];
  readonly policies: readonly PolicyView[];
}

export interface WorkspaceView {
  readonly id: string;
  readonly scope: "global" | "project";
  readonly name: string;
  readonly org: string;
  readonly path: string;
  readonly configPath: string;
  readonly isActiveWorkspace: boolean;
  readonly harnesses: readonly string[];
  readonly subscriptions: readonly HubSubscriptionView[];
  readonly effectiveRuleCount: number;
  readonly localRuleCount: number;
  readonly localPolicyCount: number;
  readonly agentsMdBytes: number;
  readonly agentsMdEstimatedTokens: number;
  readonly maxBytesCap: number;
}

export interface HarnessView {
  readonly harnessId:string;
  readonly label:string;
  readonly projectedScopeCount:number;
}

export interface GraphNode {
  readonly required?:boolean;
  readonly id: string;
  readonly kind: NodeKind;
  readonly layer: number;
  readonly label: string;
  readonly sublabel: string;
  readonly org?: string | undefined;
  readonly hubName?: string | undefined;
  readonly packName?: string | undefined;
  readonly mode?: string | undefined;
  readonly locked?: boolean | undefined;
  readonly overrides?: string | null | undefined;
  readonly transport?: string | undefined;
  readonly isDefault?: boolean | undefined;
  readonly isGlobal?: boolean | undefined;
  readonly isActiveWorkspace?: boolean | undefined;
  readonly harnessId?: string | undefined;
  readonly bytes?: number | undefined;
  readonly estimatedTokens?: number | undefined;
  readonly data: HubView | PackView | RuleView | PolicyView | WorkspaceView | HarnessView;
}

export interface GraphEdge {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly kind: EdgeKind;
  readonly label: string;
}

export interface DashboardMetrics {
  readonly hubCount: number;
  readonly packCount: number;
  readonly ruleCount: number;
  readonly lockedRuleCount: number;
  readonly policyCount: number;
  readonly workspaceCount: number;
  readonly harnessCount: number;
  readonly overallScore: number;
  readonly grade: string;
}

export interface OptimizationSummaryView {
  readonly overallScore: number;
  readonly grade: string;
  readonly domains: Readonly<Record<string, number>>;
  readonly totalActions: number;
  readonly quickWinCount: number;
  readonly recommendedNextStep: string;
}

export interface DashboardSnapshot {
  readonly ok: boolean;
  readonly revision?: string | undefined;
  readonly uiRevision?: string | undefined;
  readonly cssRevision?: string | undefined;
  readonly jsRevision?: string | undefined;
  readonly generatedAt: string;
  readonly initialView?: {
    readonly tab?: DashboardTabId | undefined;
    readonly focusHub?: string | null | undefined;
    readonly search?: string | undefined;
  };
  readonly metrics: DashboardMetrics;
  readonly optimization: OptimizationSummaryView;
  readonly hubs: readonly HubView[];
  readonly rules: readonly RuleView[];
  readonly policies: readonly PolicyView[];
  readonly workspaces: readonly WorkspaceView[];
  readonly graph: {
    readonly nodes: readonly GraphNode[];
    readonly edges: readonly GraphEdge[];
  };
}
