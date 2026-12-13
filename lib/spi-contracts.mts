// The SPI transport carries JSON. Handlers narrow operation-specific fields before use.
export interface SpiParameters {
  readonly repoRoot?: string | null;
  readonly harness?: string | null;
  readonly scope?: string | null;
  readonly checkOnly?: boolean;
  readonly fetch?: boolean;
  readonly source?: string;
  readonly rules?: readonly string[];
  readonly dryRun?: boolean;
  readonly ruleId?: string;
  readonly maxTokens?: number | null;
}
export interface SpiContext {
  readonly workspace?: string;
}
export interface SpiFailure {
  readonly ok: false;
  readonly error: {
    readonly code: 'INVALID_REQUEST' | 'INVALID_PARAMS' | 'UNSUPPORTED_OP' | 'UNAVAILABLE' | 'INTERNAL';
    readonly message: string;
    readonly retryable: boolean;
  };
}
export interface SpiSuccess<T> {
  readonly ok: true;
  readonly result: T;
}
export type SpiOutcome<T> = SpiFailure | SpiSuccess<T>;
export type SpiHandler<T> = (params: SpiParameters, context: SpiContext, env: NodeJS.ProcessEnv) => SpiOutcome<T>;
export interface ProviderBinding<T> {
  readonly contract: string;
  readonly version: string;
  readonly operations: ReadonlyMap<string, SpiHandler<T>>;
}
export interface SpiReceipt {
  readonly spi: '0.2';
  readonly id: string;
  readonly provider: 'rulebook';
  readonly contract?: string;
  readonly contractVersion?: string;
  readonly metadata?: { readonly version: string };
}
export interface Pong { readonly pong: true }
export type SpiResponse<T> = SpiReceipt & SpiOutcome<T | Pong>;
export type SpiDispatch<T> = (request: unknown, env: NodeJS.ProcessEnv) => SpiResponse<T>;
