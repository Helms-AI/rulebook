import type { Mode } from './simulation.mts';
import type { Sync } from './compiler-contracts.mjs';
import type { WriteObserver } from './journal-contracts.mjs';

export interface MigrationOptions {
  dryRun?: boolean;
  harnesses?: string[];
  removeLegacy?: boolean;
  onWrite?: WriteObserver;
}
export type MigrationFields = {
  description: string;
  mode: Mode;
  paths?: readonly string[];
  priority?: number;
};
interface Source {
  source: string;
  sourceHarness: string;
  targetPath: string;
}
interface ImportItem extends Source {
  targetRel: string;
  frontmatter: MigrationFields;
  body: string;
  supersededOnSync: boolean;
}
interface Inventory {
  repoRoot: string;
  preserved: {path:string; kind:string; reason:string}[];
  skipped: {source:string; reason:string}[];
}
export interface MigrationPlan extends Inventory { items: ImportItem[] }
export type MigrationResult = Inventory & (
  | { ok:true; dryRun:true; planned:(Source & Required<Omit<MigrationFields,'priority'>>)[] }
  | { ok:boolean; dryRun:false; migrated:{source:string; targetPath:string; mode:Mode}[];
      removedLegacy:string[]; sync:Sync }
);
