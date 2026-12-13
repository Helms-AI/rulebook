export interface Lifecycle {
  readonly owner?: string;
  readonly rationale?: string;
  readonly status?: 'active' | 'deprecated';
  readonly review_after?: string;
  readonly expires_at?: string;
  readonly requires?: readonly string[];
  readonly conflicts_with?: readonly string[];
  readonly supersedes?: readonly string[];
}
export interface DependencyRule {
  readonly slug: string;
  readonly sourcePath: string;
  readonly frontmatter: Lifecycle;
}
export interface RuleChecks {
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}
