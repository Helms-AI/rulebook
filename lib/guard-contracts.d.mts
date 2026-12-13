import type { Candidate, RegistryEntry } from './spi-directory-contracts.mjs';

export type GuardOp = 'evaluate-command' | 'evaluate-network';
export type Decision = 'allow' | 'ask' | 'deny';
export interface PolicyParams {
  command?: string;
  cwd?: string;
  harness?: string;
  url?: string;
  method?: string;
}
export interface GuardRequest {
  spi: string;
  id: string;
  contract: string;
  contractVersion: string;
  op: GuardOp;
  params: PolicyParams;
  context: {caller:string; workspace:string | null; spiHome:string};
}
export interface GuardError { code:string; message:string }
export interface GuardResult {
  decision: Decision;
  reason: string | null;
  ruleId: string | null;
}
export interface ProviderOutput {
  decision: string;
  reason?: string | null;
  justification?: string | null;
  ruleId?: string | null;
}
export type Evaluator = (op: GuardOp, params: PolicyParams) => ProviderOutput;
export interface Provider {
  id?: string;
  features?: string[];
  contractVersion?: string;
  stage?: string;
  invoke?: Evaluator;
  'evaluate-command'?(params: PolicyParams): ProviderOutput;
  'evaluate-network'?(params: PolicyParams): ProviderOutput;
}
export interface StageInfo {
  id: string;
  contractVersion: string;
  transport: string;
  stage: string;
  features: string[];
}
export type StageOptions = Pick<StageInfo,'id'|'transport'> & Partial<StageInfo>;
export interface StageContext { env:NodeJS.ProcessEnv }
export interface ExecContext extends StageContext {
  extraEnv?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  req: GuardRequest;
  providerId: string;
}
export type Response<T> = {provider:string; transport:string} & (
  | {ok:true; result:T}
  | {ok:false; error:GuardError}
);
export type GuardResponse = Response<GuardResult>;
export type StageReceipt = GuardResponse & {decision:Decision; reason?:string};
export interface GuardStage extends StageInfo {
  evaluate(op: GuardOp, params: PolicyParams, context: StageContext): GuardResponse;
}
export type StageSource = RegistryEntry | {kind:'builtin';id:string;contractVersion:string;stage:GuardStage};
export interface PipelineOptions { failMode?: 'fail-closed' | 'fail-open' }
export interface PlanOptions {
  op?: GuardOp;
  env?: NodeJS.ProcessEnv;
  workspaceRoot?: string | null;
  providers?: Provider | Provider[] | null;
  contractRange?: string;
  includeLocalFallback?: boolean;
  localEvaluator?: Evaluator | null;
}
export interface EvaluateOptions extends Omit<PlanOptions,'op'>, PipelineOptions {
  op?: string;
  params?: PolicyParams;
}
export interface Plan {
  tier: string;
  directive: string;
  disabled: boolean;
  stages: GuardStage[];
  candidates: Candidate[];
}
export interface Execution extends Pick<Plan,'tier'|'directive'|'stages'>, StageContext {
  op: GuardOp;
  params: PolicyParams;
}
export interface Evaluation {
  ok: true;
  contract: string;
  tier: string;
  directive: string;
  disabled?: boolean;
  shortCircuited: boolean;
  failClosed: boolean;
  stages: StageReceipt[];
  verdict: GuardResult & {provider:string|null;failClosed:boolean};
}
export interface GuardExplanation {
  ok: true;
  contract: string;
  contractRange: string;
  spiHome: string;
  winningTier: string;
  directive: string;
  disabled: boolean;
  stages: StageInfo[];
  candidates: Candidate[];
}

export interface WireParams extends PolicyParams {path?:string}
export interface WireRequest {
  id?:string;
  op?:string;
  params?:object;
  context?:{workspace?:string|null};
}
export interface WireVerdict extends GuardResult {
  provider:'rulebook-execpolicy';
  failClosed:true;
}
export type WireReply={id:string}&import('./spi-contracts.mjs').SpiOutcome<WireVerdict|import('./spi-contracts.mjs').Pong>;
export interface Operation {kind:'command'|'url'|'path';value:string;reason:string;ruleId:string}
