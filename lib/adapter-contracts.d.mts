import type { Rule, Mode } from './simulation.mts';

export type Harness = 'claude' | 'codex' | 'antigravity' | 'cursor' | 'copilot' | 'windsurf';
export type HarnessHomes = Readonly<Record<Harness, string>>;
export interface ClassificationOptions {
  readonly repoRoot?: string | null;
  readonly harnessHomes?: HarnessHomes | null;
  readonly env?: NodeJS.ProcessEnv;
}
export interface Classification {
  readonly scope: 'project' | 'global';
  readonly harness: Harness | 'shared';
  readonly kind: 'rule' | 'instruction' | 'policy';
  readonly rel: string;
}
export interface Projection {
  readonly content: string;
  readonly sourcePath: string;
  readonly harness: string;
  readonly mode: Mode | 'policy';
  readonly isRootManaged?: boolean;
}
export type Banner = (source: string) => string;
export type ManagedBlock = (existing: string | null, inner: string, source: string) => string;
export interface RenderOptions {
  readonly claudeOnDemand: string;
  readonly claudeManual: string;
  readonly codexIndex: boolean;
}
export interface ProjectOptions extends RenderOptions {
  readonly agentsMdMode: string;
  readonly claudeShim: string;
}
export interface GlobalOptions extends RenderOptions {
  readonly rootFileMode: string;
}
export interface RenderContext {
  readonly enabled: readonly string[];
  readonly validRules: readonly Rule[];
  readonly alwaysRules: readonly Rule[];
  readonly projections: Map<string, Projection>;
  readonly ruleProjections: Map<string, string[]>;
  readonly generatedBanner: Banner;
  readonly renderManagedBlock: ManagedBlock;
}
export interface Diagnostics {
  readonly errors: string[];
  readonly warnings: string[];
}
export interface ProjectContext extends RenderContext {
  readonly root: string;
  readonly config: ProjectOptions;
}
export interface GlobalContext extends RenderContext {
  readonly harnessHomes: HarnessHomes;
  readonly rulesRoot: string;
  readonly globalCfg: GlobalOptions;
}
export interface ProjectPlanContext extends ProjectContext, Diagnostics {
  readonly sharedRules: readonly Rule[];
  readonly shimPath: string;
  readonly shimImport: string;
}
export interface GlobalPlanContext extends GlobalContext, Diagnostics {
  renderGlobalRootFile(path: string, inner: string, mode: string, source: string): string;
  buildCodexIndex(always: readonly Rule[], modular: readonly Rule[]): string;
}
export interface Strategy<TProject, TGlobal, TSubject> {
  readonly id: string;
  readonly projectOrder?: number;
  readonly begin?: (context: TProject) => void;
  readonly project?: (context: TProject, subject: TSubject) => void;
  readonly finish?: (context: TProject) => void;
  readonly global: (context: TGlobal) => void;
}
export type HarnessAdapter = Strategy<ProjectPlanContext, GlobalPlanContext, Rule>;
export interface AdapterRegistry<TProject, TGlobal> {
  readonly ids: readonly string[];
  project(context: TProject): void;
  global(context: TGlobal): void;
}
export type HarnessRegistry = AdapterRegistry<ProjectPlanContext, GlobalPlanContext>;
