export interface BraceGroup { readonly start: number; readonly end: number }
export interface ExpansionLimits { readonly maxBytes?: number; readonly maxPatterns?: number }
export interface Expansion {
  readonly patterns: readonly string[];
  readonly hasBraces: boolean;
  readonly expandedCount: number;
  readonly totalBytes: number;
  readonly exceededBudget: boolean;
}
export interface GlobDiagnostics { readonly errors: readonly string[]; readonly warnings: readonly string[] }
export interface PathAnalysis extends GlobDiagnostics {
  readonly braceExpandedPatterns: number;
  readonly braceExpandedBytes: number;
  readonly exceededBudget: boolean;
}
export interface NormalizedGlob { readonly pattern: string; readonly warnings: readonly string[] }
export interface AntigravityGlobs extends GlobDiagnostics { readonly patterns: readonly string[]; readonly globsString: string }
export interface GlobImportOptions { readonly stripLeadingGlobstar?: boolean }
export type GlobInput = string | readonly string[] | null | undefined;
export type CanonicalPaths = readonly string[];
