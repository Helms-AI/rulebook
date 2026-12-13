import type { ParsedFields } from '../frontmatter-contracts.mjs';

export interface HubParent {
  readonly name: string;
  readonly path?: string;
  readonly remote?: string;
  readonly ref?: string;
  readonly transport?: string;
  readonly packs?: readonly string[];
  readonly include: readonly string[];
  readonly exclude: readonly string[];
  readonly hasExplicitSelection: boolean;
}
export interface HubManifest {
  readonly name: string;
  readonly version: number;
  readonly initialized: boolean;
  readonly description?: string;
  readonly synthesized?: boolean;
  readonly defaultPacks: readonly string[];
  readonly requiredPacks: readonly string[];
  readonly extends: readonly HubParent[];
}
export interface HubPack {
  readonly name: string;
  readonly file: string;
  readonly description: string;
  readonly extends: readonly string[];
  readonly rules: readonly string[];
  readonly policies: readonly string[];
}
export interface SnapshotFile {
  readonly relPath: string;
  readonly sourcePath: string;
  readonly absPath: string;
  readonly raw: string;
  readonly bytes: number;
  readonly locked: boolean;
}
export interface SnapshotRule extends SnapshotFile {
  readonly slug: string;
  readonly explicitId: string | null;
  readonly hasExplicitId: boolean;
  readonly hubName: string | null;
  readonly fromHub: boolean;
  readonly lines: number;
  readonly hasFrontmatter: boolean;
  readonly hadBom: boolean;
  readonly parseErrors: readonly string[];
  readonly frontmatter: ParsedFields;
  readonly body: string;
}
export type JsonValue = null | boolean | number | string | readonly JsonValue[] | {readonly [field:string]: JsonValue};
export interface SnapshotPolicy extends SnapshotFile {
  readonly id: string;
  readonly description: string;
  readonly harnesses: readonly string[] | null;
  readonly rules: readonly JsonValue[];
  readonly valid: boolean;
  readonly errors: readonly string[];
}
export interface FetchOptions<T> {
  readonly env?: NodeJS.ProcessEnv;
  readonly previousSnapshot?: T | null;
  readonly fetch?: boolean;
}
export interface PushOptions<T> {
  readonly env?: NodeJS.ProcessEnv;
  readonly currentSnapshot?: T | null;
}
export interface NotModified<T> {
  readonly notModified: true;
  readonly snapshot: T;
}
