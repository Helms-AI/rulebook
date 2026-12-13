import type { FileChange, FileBody } from './transaction-contracts.d.mts';

export interface RecoveryEntry {
  readonly key: string;
  readonly before: FileBody;
  readonly afterDigest: string;
  readonly mode: number | null;
}
export type Journal = ({version:1}|{version:2;encoding:'base64'}) & {
  readonly id: string;
  readonly pid: number;
  readonly scope: string;
  readonly entries: readonly RecoveryEntry[];
}
export interface JournalLocation {
  readonly scope: string;
  readonly file: string;
}
export type WriteObserver = (change: FileChange) => void;
