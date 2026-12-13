import type { Lifecycle } from './governance-contracts.d.mts';
import type { Mode } from './simulation.mts';

export type Scalar = string | number | boolean | null;
export type YamlValue = Scalar | YamlValue[];
export interface CanonicalMetadata extends Lifecycle {
  readonly mode: Mode;
  readonly id?: string;
  readonly paths?: readonly string[];
  readonly harnesses?: readonly string[];
  readonly description?: string;
  readonly priority?: number;
  readonly locked?: boolean;
  readonly overrides?: string;
}
export type Candidate<T> = { [Field in keyof T]?: YamlValue };
export interface ParsedFields extends Candidate<CanonicalMetadata> {
  [field: string]: YamlValue | undefined;
}
export interface MarkdownDocument {
  readonly hasFrontmatter: boolean;
  readonly hadBom: boolean;
  readonly data: ParsedFields;
  readonly body: string;
  readonly rawFrontmatter: string;
  readonly errors: readonly string[];
}
export interface QuoteOptions { readonly alwaysQuote?: boolean }
export interface SerializeOptions {
  readonly keyOrder?: readonly string[];
  readonly alwaysQuoteKeys?: ReadonlySet<string>;
}
export interface SerializedFields {
  readonly [key: string]: Scalar | readonly Scalar[] | undefined;
}
