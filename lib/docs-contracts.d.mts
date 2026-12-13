export interface ReferenceOptions {
  provider?: string;
  referencesDir?: string;
}
export interface ReadOptions extends ReferenceOptions {
  uri?: string;
  topic?: string;
}
export interface SearchOptions extends ReferenceOptions { limit?: number }
export interface ReferenceSummary {
  uri: string;
  provider: string;
  topic: string;
  title: string;
  summary: string;
}
interface Metadata extends ReferenceSummary {
  tags: string[];
  verified: string;
}
export interface ReferenceFile extends Metadata {
  relPath: string;
  sources: string[];
  body: string;
  raw: string;
  parseErrors: readonly string[];
}
export interface Listing extends Metadata { file: string }
export interface Document extends Listing {
  sources: string[];
  content: string;
}
export interface SearchHit extends ReferenceSummary {
  score: number;
  snippet: string;
}
export interface ProviderGuidance {
  projection: string;
  constraints: string[];
  docs: string[];
}
export interface TopicGuidance {
  topic: string;
  guidance: string;
  providers: Record<'claude' | 'codex' | 'antigravity', ProviderGuidance>;
}
export interface Matrix<T extends string> {
  topics: readonly T[];
  matrix: Record<T, TopicGuidance>;
}
