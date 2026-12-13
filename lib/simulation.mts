import { posix } from 'node:path';

export type Mode = 'always' | 'manual' | 'on-demand' | 'glob';
export interface Rule {
  readonly slug: string;
  readonly sourcePath: string;
  readonly relPath: string;
  readonly originHub: string | null;
  readonly locked: boolean;
  readonly body: string;
  readonly frontmatter: {
    readonly mode: Mode;
    readonly paths?: readonly string[];
    readonly harnesses?: readonly string[];
    readonly description?: string;
  };
}
export interface Replacement {
  readonly overridden: string;
  readonly by: string;
  readonly reason: string;
}
export interface Plan {
  readonly rules: readonly Rule[];
  readonly overrides: readonly Replacement[];
  readonly errors: readonly string[];
  readonly enabled: readonly string[];
  readonly destinations: ReadonlyMap<string, readonly string[]>;
  readonly projections: ReadonlyMap<string, { readonly harness: string }>;
}
export interface Scenario {
  readonly harness: string;
  readonly files: readonly string[];
  readonly task: string;
  readonly requested: readonly string[];
}
export type Relevance = 'included' | 'candidate' | 'excluded';
export interface Decision {
  readonly relevance: Relevance;
  readonly reason: string;
}
export interface DecisionRow extends Decision {
  readonly id: string;
  readonly source: string;
  readonly origin: string | null;
  readonly locked: boolean;
  readonly mode: Mode;
  readonly destinations: readonly string[];
  readonly bodyBytes: number;
}
export interface Simulation {
  readonly ok: boolean;
  readonly harness: string;
  readonly errors: readonly string[];
  readonly rules: readonly DecisionRow[];
  readonly overrides: readonly Replacement[];
  readonly includedBodyBytes: number;
  readonly estimatedBodyTokens: number;
}
export interface Matcher<T> {
  matches(value: T, pattern: string): boolean;
}
export type Applicability<T> = (subject: T, input: Scenario) => Decision;
export type Strategies = Readonly<Record<Mode, Applicability<Rule>>>;
const nativeGlob: Matcher<string> = {
  matches: (file, pattern) => posix.matchesGlob(file, pattern.replace(/^\.\//, '')),
};

export function createStrategies(glob: Matcher<string> = nativeGlob): Strategies {
  return {
    always: () => ({ relevance: 'included', reason: 'always' }),
    manual: (rule, input) => input.requested.includes(rule.slug)
      ? { relevance: 'included', reason: 'explicit request' }
      : { relevance: 'excluded', reason: 'manual request required' },
    glob: (rule, input) => {
      const pattern = rule.frontmatter.paths?.find(p => input.files.some(file => glob.matches(file, p)));
      return pattern ? { relevance: 'included', reason: 'path matches ' + pattern }
        : { relevance: 'excluded', reason: 'no matching file' };
    },
    'on-demand': (rule, input) => {
      const terms = new Set(input.task.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu));
      const words = rule.frontmatter.description?.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];
      const overlap = words.find(word => terms.has(word));
      return overlap ? { relevance: 'candidate', reason: 'topic keyword: ' + overlap }
        : { relevance: 'excluded', reason: 'no topic keyword match' };
    },
  };
}

function destinations(plan: Plan, rule: Rule, harness: string): string[] {
  return (plan.destinations.get(rule.relPath) ?? []).filter(destination => {
    if (destination.endsWith('#modular-rules-index')) return harness === 'codex';
    const target = plan.projections.get(destination)?.harness;
    return target === harness || (target === 'shared' && ['claude', 'codex', 'antigravity'].includes(harness));
  });
}

export function simulate(plan: Plan, input: Scenario, strategies: Strategies = createStrategies()): Simulation {
  const { harness } = input;
  const errors = [...plan.errors];
  const enabled = plan.enabled.includes(harness);
  if (!enabled) errors.push('Harness is not enabled: ' + harness);
  const rules = plan.rules.map((rule): DecisionRow => {
    const mode = rule.frontmatter.mode;
    const targets = destinations(plan, rule, harness);
    let decision: Decision;
    if (!enabled) decision = { relevance: 'excluded', reason: 'disabled harness' };
    else if (rule.frontmatter.harnesses && !rule.frontmatter.harnesses.includes(harness)) {
      decision = { relevance: 'excluded', reason: 'different harness' };
    } else if (!targets.length) decision = { relevance: 'excluded', reason: 'no native projection or index entry' };
    else decision = strategies[mode](rule, input);
    return {
      ...decision, id: rule.slug, origin: rule.originHub, source: rule.sourcePath, mode,
      locked: rule.locked, destinations: targets, bodyBytes: Buffer.byteLength(rule.body),
    };
  });
  const bytes = rules.reduce((sum, row) => row.relevance === 'included' ? sum + row.bodyBytes : sum, 0);
  return { ok: !errors.length, harness, errors, rules, overrides: plan.overrides,
    includedBodyBytes: bytes, estimatedBodyTokens: Math.ceil(bytes / 4) };
}

export interface ImpactFilter {
  readonly hub: string;
  readonly rule?: string;
}
export interface ImpactRow {
  readonly source: string;
  readonly id: string;
  readonly replacedBy: string | null;
  readonly projections: readonly string[];
  readonly harnesses: readonly string[];
  readonly bodyBytes: number;
}
export interface WorkspaceImpact {
  readonly workspace: string;
  readonly rules: readonly ImpactRow[];
  readonly errors: readonly string[];
}
export interface WorkspacePlan extends Plan {
  readonly inventory: readonly Pick<Rule, 'slug' | 'sourcePath' | 'relPath' | 'body'>[];
}
export interface ImpactReport {
  readonly ok: boolean;
  readonly scope: 'local snapshots';
  readonly scanned: number;
  readonly workspaces: readonly WorkspaceImpact[];
}
export type SnapshotReader = (workspace: string) => WorkspacePlan;

export function assessImpact(
  filter: ImpactFilter, roots: readonly string[], read: SnapshotReader,
): ImpactReport {
  if (!filter.hub.trim()) throw new Error('A hub name is required');
  const workspaces: WorkspaceImpact[] = [];
  const unique = [...new Set(roots)].sort();
  const prefix = 'hub/' + filter.hub + '/';
  for (const workspace of unique) {
    try {
      const plan = read(workspace);
      const rules: ImpactRow[] = [];
      const active = new Map(plan.rules.map(rule => [rule.relPath, rule]));
      const overrides = new Map<string, string>();
      for (const row of plan.overrides) {
        if (!overrides.has(row.overridden)) overrides.set(row.overridden, row.by);
      }
      for (const source of plan.inventory) {
        if (!source.relPath.startsWith(prefix)) continue;
        const path = source.relPath.slice(prefix.length);
        if (filter.rule && ![source.slug, path, path.replace(/\.md$/, '')].includes(filter.rule)) continue;
        const rule = active.get(source.relPath);
        const harnesses = rule ? plan.enabled.filter(h => destinations(plan, rule, h).length > 0) : [];
        rules.push({
          source: source.sourcePath, id: source.slug,
          replacedBy: overrides.get(source.sourcePath) ?? null,
          projections: plan.destinations.get(source.relPath) ?? [], harnesses,
          bodyBytes: Buffer.byteLength(source.body),
        });
      }
      if (rules.length || plan.errors.length) workspaces.push({ workspace, rules, errors: plan.errors });
    } catch (error) {
      workspaces.push({ workspace, rules: [], errors: [error instanceof Error ? error.message : String(error)] });
    }
  }
  return { ok: workspaces.every(w => !w.errors.length), scope: 'local snapshots', scanned: unique.length, workspaces };
}
