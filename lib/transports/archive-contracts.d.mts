export interface ExtractOptions {
  readonly stripFirstComponent?: boolean | 'auto';
  readonly subpath?: string;
  readonly filterHubFiles?: boolean;
}
export interface PackOptions { readonly gzip?: boolean; readonly mtimeSeconds?: number }
export interface TarHeader {
  readonly name: string;
  readonly size: number;
  readonly mtimeSeconds: number;
  readonly typeFlag: '0' | 'x';
  readonly mode: number;
}
export type ArchiveFiles = Record<string,string | null> | Map<string,string | null> | null | undefined;
export type ArchivePair = readonly [path: string, content: string];
export interface ArchiveEntries { readonly files: Map<string, string> }
export interface TarEntries extends ArchiveEntries { readonly paxCommitSha: string | null }
export interface DetectedArchive extends TarEntries { readonly format: 'tar' | 'zip' }
export interface PaxMetadata { path?: string; comment?: string }
