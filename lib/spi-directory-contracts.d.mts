import type { ContractVersion } from './spi-version.mjs';
export interface Binding {
  provider?: string;
  contractRange?: string;
  order?: string[];
  preferred?: string[];
  disabled?: string[];
}
export interface HarnessRecord {
  adapter?: string;
  rulebookAdapter?: string;
  configDir?: string;
}
export interface DiscoveryResult {
  detectedIds?: string[];
  homes?: Record<string, string>;
  harnesses?: Record<string, HarnessRecord>;
  updatedAt?: string | null;
}
export interface DiscoveryStatic {
  detect?: DiscoveryResult;
  'resolve-homes'?: DiscoveryResult;
}
export interface Transports {
  state?: { registryFile?: string; workspacesDir?: string };
  static?: DiscoveryStatic;
  exec?: { command?: string; args?: string[]; env?: Record<string,string>; timeoutMs?: number };
}
export interface Descriptor extends Transports {
  id: string;
  contract: string;
  transport: string;
  contractVersion?: string;
  features?: string[];
  enabled?: boolean;
  priority?: number;
  stage?: string;
  transports?: Transports;
  opRouting?: Record<string,string[]>;
}
export interface DirectoryRequest {
  contractId: string;
  env?: NodeJS.ProcessEnv;
  workspaceRoot?: string | null;
  contractRange?: string;
  requiredFeatures?: readonly string[];
  optionalFeatureCheck?: string | null;
  bindEnvVar?: string | null;
  requireSyncDiscoveryTransport?: boolean;
}
export interface Candidate {
  id: string;
  status: 'eligible' | 'skipped' | 'selected' | 'directive';
  contractVersion?: string;
  transport?: string;
  reason?: string;
  detail?: string;
  priority?: number;
  tier?: string;
}
export interface RegistryEntry {
  kind: 'registry';
  id: string;
  file: string;
  descriptor: Descriptor;
  contractVersion: string;
  parsedVer: ContractVersion;
}
export interface DirectorySnapshot {
  envVal: string | null;
  wsBind: Binding | null;
  userBind: Binding | null;
  disabledSet: Set<string>;
  activeRanges: string[];
  eligible: RegistryEntry[];
  candidates: Candidate[];
}
export type PermissionResult = { ok: true } | { ok: false; reason: string };

export type DiscoveryOp = 'detect' | 'resolve-homes';
export interface DiscoveryParams {
  scope?: 'global' | 'project';
  repoRoot?: string | null;
}
export interface DiscoveryProvider {
  id?: string;
  features?: string[];
  contractVersion?: string;
  invoke?(operation: DiscoveryOp, params: DiscoveryParams): DiscoveryResult | null;
  detect?(params: DiscoveryParams): DiscoveryResult | null;
  'resolve-homes'?(params: DiscoveryParams): DiscoveryResult | null;
}
export interface DiscoveryOptions {
  env?: NodeJS.ProcessEnv;
  workspaceRoot?: string | null;
  provider?: DiscoveryProvider | null;
  contractRange?: string;
}
export interface DetectOptions extends DiscoveryParams {
  env?: NodeJS.ProcessEnv;
  provider?: DiscoveryProvider | null;
}
export type Winner = RegistryEntry | {
  kind: 'injected';
  id: string;
  contractVersion: string;
  provider: DiscoveryProvider;
};
export interface DiscoveryPlan {
  tier: 'injected' | 'env' | 'workspace' | 'user-binding' | 'auto-priority' | 'fallback';
  directive: string;
  winner: Winner | null;
  candidates: Candidate[];
}
export interface Invocation {
  ok: true;
  provider: string;
  transport: string;
  result: DiscoveryResult;
}
export interface DiscoveryMetadata {
  provider: string;
  tier: DiscoveryPlan['tier'];
  transport: string;
  updatedAt: string | null;
}
export interface ResolvedHomes extends DiscoveryMetadata {
  claude: string;
  codex: string;
  antigravity: string;
  cursor: string;
  copilot: string;
  windsurf: string;
}
export interface Detection extends DiscoveryMetadata {
  ok: true;
  scope: 'project' | 'global';
  harnesses: string[];
  sources: string[];
  contract: string;
  providerAvailable: boolean;
  candidates: Candidate[];
}
export interface Explanation {
  ok: true;
  contract: string;
  contractRange: string;
  spiHome: string;
  winningTier: DiscoveryPlan['tier'];
  directive: string;
  winner: { id: string; contractVersion: string; transport: string; features: string[] };
  candidates: Candidate[];
}
export interface DiscoveryRequest {
  spi: string;
  id: string;
  contract: string;
  contractVersion: string;
  op: DiscoveryOp;
  params: DiscoveryParams;
  context: { caller: string };
}
