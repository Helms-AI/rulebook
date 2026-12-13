// Zero-dependency Harness SPI v0.2 IoC Consumer & Pipeline Port (harness-discovery@1, policy-guard@1)
// and Provider Registration (policy-guard@1).
// Rulebook NEVER references any concrete discovery or guard plugin; any provider conforming to the contract
// (static JSON, state projection, exec CLI in any language, hybrid, or in-process DI mock) plugs in seamlessly.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { satisfiesRangeLite } from './spi-version.mjs';
import { resolveSpiHome, getTransportCfg, discoverContractCandidates } from './spi-directory.mjs';
export { resolveSpiHome };
import path from 'node:path';

import { RULEBOOK_PLUGIN_ROOT, RULEBOOK_PKG, SPI_VERSION, HARNESS_DISCOVERY_CONTRACT } from './spi-discovery.mjs';
export { SPI_VERSION, HARNESS_DISCOVERY_CONTRACT };
export { HARNESS_DISCOVERY_CONTRACT_RANGE, resolveHarnessHomesFromSpi, detectActiveHarnesses, explainHarnessDiscovery } from './spi-discovery.mjs';
import { POLICY_GUARD_CONTRACT, POLICY_GUARD_CONTRACT_VERSION, POLICY_GUARD_CONTRACT_RANGE } from './spi-registration.mjs';
export * from './spi-registration.mjs';
/** @import { GuardOp, Decision, PolicyParams, GuardRequest, GuardError, Provider, StageOptions, StageContext, ExecContext, GuardResponse, StageReceipt, GuardStage, StageSource, Evaluator, PipelineOptions, PlanOptions, EvaluateOptions, Plan, Execution, Evaluation, GuardExplanation } from './guard-contracts.mjs' */
/** @import { Candidate, RegistryEntry } from './spi-directory-contracts.mjs' */

const POLICY_GUARD_BIND_ENV_VAR = 'HARNESS_SPI_BIND_POLICY_GUARD_V1';
const DECISION_RANK = Object.freeze({ allow: 0, ask: 1, deny: 2 });
const BUILTIN_POLICY_GUARD_ID = 'rulebook-execpolicy';

/** @param {unknown} raw @returns {Decision | null} */
function normalizeWirePolicyDecision(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (s === 'deny' || s === 'forbidden') return 'deny';
  if (s === 'ask' || s === 'prompt') return 'ask';
  if (s === 'allow') return 'allow';
  return null;
}

/** @param {GuardOp} op @param {PolicyParams} params @param {string} [contractVersion] @param {NodeJS.ProcessEnv} [env] @returns {GuardRequest} */
function buildPolicyWireRequest(op, params, contractVersion = POLICY_GUARD_CONTRACT_VERSION, env = process.env) {
  return {
    spi: SPI_VERSION,
    id: `rb_${crypto.randomBytes(4).toString('hex')}`,
    contract: POLICY_GUARD_CONTRACT,
    contractVersion,
    op,
    params,
    context: {
      caller: `rulebook@${RULEBOOK_PKG.version}`,
      workspace: params?.cwd || null,
      spiHome: resolveSpiHome(env),
    },
  };
}

/** @param {string|undefined} command @param {string[]|undefined} args @param {ExecContext} context @returns {GuardResponse} */
function invokePolicyExecCommand(command, args, { env, extraEnv = {}, timeoutMs = 2500, req, providerId }) {
  if (!command) {
    return {
      ok: false,
      provider: providerId,
      transport: 'exec',
      error: { code: 'UNAVAILABLE', message: `Provider "${providerId}" missing exec.command` },
    };
  }
  const out = spawnSync(command, Array.isArray(args) ? args : [], {
    env: { ...env, ...extraEnv, HARNESS_SPI_VERSION: SPI_VERSION },
    input: `${JSON.stringify(req)}\n`,
    encoding: 'utf8',
    timeout: Math.max(100, Number(timeoutMs) || 2500),
    shell: false,
  });

  if (out.error) {
    const isTimeout = ('code' in out.error && out.error.code === 'ETIMEDOUT') || out.signal === 'SIGTERM';
    return {
      ok: false,
      provider: providerId,
      transport: 'exec',
      error: {
        code: isTimeout ? 'TIMEOUT' : 'UNAVAILABLE',
        message: out.error.message || `Exec failed for "${providerId}"`,
      },
    };
  }
  if (out.signal) {
    return {
      ok: false,
      provider: providerId,
      transport: 'exec',
      error: {
        code: out.signal === 'SIGTERM' ? 'TIMEOUT' : 'INTERNAL',
        message: `Provider "${providerId}" terminated by signal ${out.signal}`,
      },
    };
  }
  if (out.status !== 0) {
    const stderr = (out.stderr || '').trim();
    return {
      ok: false,
      provider: providerId,
      transport: 'exec',
      error: {
        code: 'INTERNAL',
        message: stderr ? `Provider "${providerId}" exited ${out.status}: ${stderr}` : `Provider "${providerId}" exited with status ${out.status}`,
      },
    };
  }

  const rawOut = String(out.stdout || '').trim();
  if (!rawOut) {
    return {
      ok: false,
      provider: providerId,
      transport: 'exec',
      error: { code: 'SCHEMA_MISMATCH', message: `Provider "${providerId}" produced empty stdout` },
    };
  }

  /** @type {unknown} */
  let parsed;
  try {
    const lines = rawOut.split('\n').map((l) => l.trim()).filter(Boolean);
    parsed = JSON.parse(lines.at(-1) ?? '');
  } catch (err) {
    return {
      ok: false,
      provider: providerId,
      transport: 'exec',
      error: { code: 'SCHEMA_MISMATCH', message: `Provider "${providerId}" emitted invalid JSON: ${err instanceof Error ? err.message : String(err)}` },
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      provider: providerId,
      transport: 'exec',
      error: { code: 'SCHEMA_MISMATCH', message: `Provider "${providerId}" response must be a JSON object` },
    };
  }
  if (!('ok' in parsed) || parsed.ok !== true) {
    return {
      ok: false,
      provider: providerId,
      transport: 'exec',
      error: 'error' in parsed && isGuardError(parsed.error)
        ? parsed.error
        : { code: 'INTERNAL', message: `Provider "${providerId}" returned ok: false` },
    };
  }

  const result = 'result' in parsed ? parsed.result : null;
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return {
      ok: false,
      provider: providerId,
      transport: 'exec',
      error: { code: 'SCHEMA_MISMATCH', message: `Provider "${providerId}" missing result object` },
    };
  }
  const reported = 'decision' in result ? result.decision : undefined;
  const decision = normalizeWirePolicyDecision(reported);
  if (!decision) {
    return {
      ok: false,
      provider: providerId,
      transport: 'exec',
      error: { code: 'SCHEMA_MISMATCH', message: `Provider "${providerId}" returned invalid decision "${reported}"` },
    };
  }

  return {
    ok: true,
    provider: providerId,
    transport: 'exec',
    result: {
      decision,
      reason: 'reason' in result && result.reason ? String(result.reason) : 'justification' in result && result.justification ? String(result.justification) : null,
      ruleId: 'ruleId' in result && result.ruleId ? String(result.ruleId) : null,
    },
  };
}

/** @param {unknown} error @returns {error is GuardError} */
function isGuardError(error) {
  return !!error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
    && 'code' in error && typeof error.code === 'string';
}

// GoF Chain of Responsibility / Pipes-and-Filters stage contract for policy-guard@1.
class PolicyGuardStage {
  /** @param {StageOptions} options */
  constructor({ id, contractVersion = POLICY_GUARD_CONTRACT_VERSION, transport, stage = 'policy', features = [] }) {
    this.id = id;
    this.contractVersion = contractVersion;
    this.transport = transport;
    this.stage = stage;
    this.features = features;
  }

  /** @param {GuardOp} _op @param {PolicyParams} _params @param {StageContext} _ctx @returns {GuardResponse} */
  evaluate(_op, _params, _ctx) {
    throw new Error('PolicyGuardStage.evaluate() must be implemented by concrete stage');
  }
}

class InjectedPolicyGuardStage extends PolicyGuardStage {
  /** @param {Provider} provider */
  constructor(provider) {
    super({
      id: provider.id || 'injected-policy-guard',
      contractVersion: provider.contractVersion || POLICY_GUARD_CONTRACT_VERSION,
      transport: 'injected',
      stage: provider.stage || 'policy',
      features: Array.isArray(provider.features) ? provider.features : ['evaluate-command', 'evaluate-network'],
    });
    this.provider = provider;
  }

  /** @override @param {GuardOp} op @param {PolicyParams} params @returns {GuardResponse} */
  evaluate(op, params) {
    try {
      const fn = this.provider[op];
      if (!this.provider.invoke && typeof fn !== 'function') {
        return {
          ok: false,
          provider: this.id,
          transport: 'injected',
          error: { code: 'UNSUPPORTED_OP', message: `Injected provider "${this.id}" does not implement "${op}"` },
        };
      }
      const raw = this.provider.invoke ? this.provider.invoke(op, params) : fn?.(params);
      if (raw && 'then' in raw && typeof raw.then === 'function') {
        return {
          ok: false,
          provider: this.id,
          transport: 'injected',
          error: { code: 'INTERNAL', message: `Injected provider "${this.id}" returned an async Promise in sync pipeline` },
        };
      }
      const decision = normalizeWirePolicyDecision(raw?.decision);
      if (!decision) {
        return {
          ok: false,
          provider: this.id,
          transport: 'injected',
          error: { code: 'SCHEMA_MISMATCH', message: `Injected provider "${this.id}" returned invalid decision "${raw?.decision}"` },
        };
      }
      return {
        ok: true,
        provider: this.id,
        transport: 'injected',
        result: {
          decision,
          reason: raw?.reason ? String(raw.reason) : raw?.justification ? String(raw.justification) : null,
          ruleId: raw?.ruleId ? String(raw.ruleId) : null,
        },
      };
    } catch (err) {
      return {
        ok: false,
        provider: this.id,
        transport: 'injected',
        error: { code: 'INTERNAL', message: err instanceof Error ? err.message : String(err) },
      };
    }
  }
}

class ExecPolicyGuardStage extends PolicyGuardStage {
  /** @param {RegistryEntry} candidate */
  constructor(candidate) {
    const desc = candidate.descriptor;
    super({
      id: candidate.id,
      contractVersion: candidate.contractVersion || POLICY_GUARD_CONTRACT_VERSION,
      transport: 'exec',
      stage: desc.stage || 'policy',
      features: Array.isArray(desc.features) ? desc.features : [],
    });
    this.execCfg = getTransportCfg(desc, 'exec');
  }

  /** @override @param {GuardOp} op @param {PolicyParams} params @param {StageContext} context @returns {GuardResponse} */
  evaluate(op, params, { env }) {
    const req = buildPolicyWireRequest(op, params, this.contractVersion, env);
    return invokePolicyExecCommand(this.execCfg?.command, this.execCfg?.args, {
      env,
      extraEnv: this.execCfg?.env || {},
      timeoutMs: this.execCfg?.timeoutMs ?? 2500,
      req,
      providerId: this.id,
    });
  }
}

class UnsupportedTransportPolicyGuardStage extends PolicyGuardStage {
  /** @param {RegistryEntry} candidate */
  constructor(candidate) {
    super({
      id: candidate.id,
      contractVersion: candidate.contractVersion || POLICY_GUARD_CONTRACT_VERSION,
      transport: candidate.descriptor?.transport || 'unknown',
      stage: candidate.descriptor?.stage || 'policy',
      features: Array.isArray(candidate.descriptor?.features) ? candidate.descriptor.features : [],
    });
  }

  /** @override @returns {GuardResponse} */
  evaluate() {
    return {
      ok: false,
      provider: this.id,
      transport: this.transport,
      error: {
        code: 'UNAVAILABLE',
        message: `Provider "${this.id}" uses transport "${this.transport}" without an exec fallback`,
      },
    };
  }
}

class BuiltinPolicyGuardStage extends PolicyGuardStage {
  /** @param {Evaluator | null} [localEvaluator] */
  constructor(localEvaluator = null) {
    super({
      id: BUILTIN_POLICY_GUARD_ID,
      contractVersion: POLICY_GUARD_CONTRACT_VERSION,
      transport: localEvaluator ? 'builtin' : 'exec',
      stage: 'policy',
      features: ['evaluate-command', 'evaluate-network', 'evaluate-file-write', 'compound-shell'],
    });
    this.localEvaluator = localEvaluator;
  }

  /** @override @param {GuardOp} op @param {PolicyParams} params @param {StageContext} context @returns {GuardResponse} */
  evaluate(op, params, { env }) {
    if (typeof this.localEvaluator === 'function') {
      try {
        const raw = this.localEvaluator(op, params);
        const decision = normalizeWirePolicyDecision(raw?.decision === 'default' ? 'allow' : raw?.decision);
        if (!decision) {
          return {
            ok: false,
            provider: this.id,
            transport: 'builtin',
            error: { code: 'SCHEMA_MISMATCH', message: `Local evaluator returned invalid decision "${raw?.decision}"` },
          };
        }
        return {
          ok: true,
          provider: this.id,
          transport: 'builtin',
          result: {
            decision,
            reason: raw?.reason ? String(raw.reason) : null,
            ruleId: raw?.ruleId ? String(raw.ruleId) : null,
          },
        };
      } catch (err) {
        return {
          ok: false,
          provider: this.id,
          transport: 'builtin',
          error: { code: 'INTERNAL', message: err instanceof Error ? err.message : String(err) },
        };
      }
    }

    const guardScript = path.join(RULEBOOK_PLUGIN_ROOT, 'scripts', 'spi-policy-guard.mjs');
    const req = buildPolicyWireRequest(op, params, this.contractVersion, env);
    return invokePolicyExecCommand(process.execPath, [guardScript], {
      env,
      timeoutMs: 2500,
      req,
      providerId: this.id,
    });
  }
}

// GoF Strategy: fail-fast-deny pipeline reducer with fail-closed semantics on stage errors.
class FailFastDenyPipelineStrategy {
  /** @param {PipelineOptions} [options] */
  constructor({ failMode = 'fail-closed' } = {}) {
    this.failMode = failMode;
  }

  /** @param {Execution} input @returns {Evaluation} */
  execute({ stages, op, params, tier, directive, env }) {
    /** @type {StageReceipt[]} */
    const stageResults = [];
    /** @type {Decision} */
    let finalDecision = 'allow';
    let winningStage = null;

    for (const stage of stages) {
      const res = stage.evaluate(op, params, { env });
      if (!res.ok) {
        const decision = this.failMode === 'fail-closed' ? 'deny' : 'allow';
        const reason = `Stage "${stage.id}" failed (${this.failMode}): ${res.error?.message || 'unknown error'}`;
        stageResults.push({
          provider: stage.id,
          ok: false,
          transport: res.transport || stage.transport,
          error: res.error,
          decision,
          reason,
        });
        if (decision === 'deny') {
          return {
            ok: true,
            contract: POLICY_GUARD_CONTRACT,
            tier,
            directive,
            shortCircuited: true,
            failClosed: true,
            stages: stageResults,
            verdict: {
              decision: 'deny',
              reason,
              ruleId: null,
              provider: stage.id,
              failClosed: true,
            },
          };
        }
        continue;
      }

      const dec = res.result.decision;
      /** @type {StageReceipt} */
      const st = {
        provider: stage.id,
        ok: true,
        transport: res.transport || stage.transport,
        decision: dec,
        result: res.result,
      };
      stageResults.push(st);

      if (DECISION_RANK[dec] > DECISION_RANK[finalDecision]) {
        finalDecision = dec;
        winningStage = st;
      }

      if (dec === 'deny') {
        return {
          ok: true,
          contract: POLICY_GUARD_CONTRACT,
          tier,
          directive,
          shortCircuited: true,
          failClosed: false,
          stages: stageResults,
          verdict: {
            decision: 'deny',
            reason: res.result.reason || `Denied by ${stage.id}`,
            ruleId: res.result.ruleId || null,
            provider: stage.id,
            failClosed: false,
          },
        };
      }
    }

    return {
      ok: true,
      contract: POLICY_GUARD_CONTRACT,
      tier,
      directive,
      shortCircuited: false,
      failClosed: false,
      stages: stageResults,
      verdict: {
        decision: finalDecision,
        reason: winningStage?.result?.reason || null,
        ruleId: winningStage?.result?.ruleId || null,
        provider: winningStage?.provider || null,
        failClosed: false,
      },
    };
  }
}

/** @param {StageSource} candidate @returns {GuardStage} */
function createStageFromCandidate(candidate) {
  if (candidate.kind === 'builtin') return candidate.stage;
  const desc = candidate.descriptor;
  if (desc.transport === 'exec' || (desc.transport === 'hybrid' && getTransportCfg(desc, 'exec'))) {
    return new ExecPolicyGuardStage(candidate);
  }
  return new UnsupportedTransportPolicyGuardStage(candidate);
}

/** @param {PlanOptions} [options] @returns {Plan} */
function resolvePolicyGuardPipeline({
  op = 'evaluate-command',
  env = process.env,
  workspaceRoot = null,
  providers = null,
  contractRange = POLICY_GUARD_CONTRACT_RANGE,
  includeLocalFallback = true,
  localEvaluator = null,
} = {}) {
  // Tier 1: Programmatic Constructor DI
  if (providers !== null && providers !== undefined) {
    const list = (Array.isArray(providers) ? providers : [providers]).filter(Boolean);
    const stages = [];
    /** @type {Candidate[]} */
    const candidates = [];
    for (const [i, p] of list.entries()) {
      const ver = p.contractVersion || POLICY_GUARD_CONTRACT_VERSION;
      const id = p.id || `injected-guard-${i}`;
      if (!satisfiesRangeLite(ver, contractRange)) {
        candidates.push({ id, status: 'skipped', tier: 'injected', reason: 'version-mismatch', contractVersion: ver, transport: 'injected' });
        continue;
      }
      if (op === 'evaluate-network' && Array.isArray(p.features) && !p.features.includes('evaluate-network')) {
        candidates.push({ id, status: 'skipped', tier: 'injected', reason: 'missing-feature', detail: 'evaluate-network', contractVersion: ver, transport: 'injected' });
        continue;
      }
      stages.push(new InjectedPolicyGuardStage(p));
      candidates.push({ id, status: 'selected', tier: 'injected', contractVersion: ver, transport: 'injected' });
    }
    return {
      tier: 'injected',
      directive: stages.map((s) => s.id).join(',') || 'none',
      disabled: false,
      stages,
      candidates,
    };
  }

  // Tier 2: Environment override directive
  const envRaw = env[POLICY_GUARD_BIND_ENV_VAR] ? String(env[POLICY_GUARD_BIND_ENV_VAR]).trim() : null;
  if (envRaw === 'disabled') {
    return {
      tier: 'env',
      directive: 'disabled',
      disabled: true,
      stages: [],
      candidates: [{ id: 'disabled', status: 'directive', tier: 'env' }],
    };
  }
  if (envRaw === 'builtin') {
    const builtinStage = new BuiltinPolicyGuardStage(localEvaluator);
    return {
      tier: 'env',
      directive: 'builtin',
      disabled: false,
      stages: includeLocalFallback === false ? [] : [builtinStage],
      candidates: [{ id: BUILTIN_POLICY_GUARD_ID, status: 'selected', tier: 'env', transport: builtinStage.transport }],
    };
  }

  const { envVal, wsBind, userBind, disabledSet, eligible, candidates } = discoverContractCandidates({
    contractId: POLICY_GUARD_CONTRACT,
    env,
    workspaceRoot,
    contractRange,
    requiredFeatures: op === 'evaluate-command' ? ['evaluate-command'] : [],
    optionalFeatureCheck: op === 'evaluate-network' ? 'evaluate-network' : null,
    bindEnvVar: POLICY_GUARD_BIND_ENV_VAR,
  });

  if (wsBind?.provider === 'disabled' || userBind?.provider === 'disabled') {
    const tier = wsBind?.provider === 'disabled' ? 'workspace' : 'user-binding';
    return {
      tier,
      directive: 'disabled',
      disabled: true,
      stages: [],
      candidates,
    };
  }

  if (wsBind?.provider === 'builtin' || userBind?.provider === 'builtin') {
    const tier = wsBind?.provider === 'builtin' ? 'workspace' : 'user-binding';
    const builtinStage = new BuiltinPolicyGuardStage(localEvaluator);
    return {
      tier,
      directive: 'builtin',
      disabled: false,
      stages: includeLocalFallback === false ? [] : [builtinStage],
      candidates,
    };
  }

  const explicitOrder = envVal
    ? envVal.split(',').map((s) => s.trim()).filter(Boolean)
    : Array.isArray(wsBind?.order) && wsBind.order.length > 0
      ? wsBind.order
      : Array.isArray(userBind?.order) && userBind.order.length > 0
        ? userBind.order
        : null;

  /** @type {StageSource[]} */
  const pool = [...eligible];
  const builtinOnDiskOrDisabled =
    disabledSet.has(BUILTIN_POLICY_GUARD_ID) ||
    candidates.some((c) => c.id === BUILTIN_POLICY_GUARD_ID);

  if (includeLocalFallback !== false && !builtinOnDiskOrDisabled) {
    pool.push({
      kind: 'builtin',
      id: BUILTIN_POLICY_GUARD_ID,
      contractVersion: POLICY_GUARD_CONTRACT_VERSION,
      stage: new BuiltinPolicyGuardStage(localEvaluator),
    });
  }

  let ordered = pool;
  let tier = eligible.length > 0 ? 'auto-priority' : 'fallback';
  if (explicitOrder) {
    tier = envVal ? 'env' : wsBind?.order?.length ? 'workspace' : 'user-binding';
    const byId = new Map(pool.map((e) => [e.id, e]));
    const pinned = explicitOrder.map((id) => byId.get(id)).filter(stage => stage !== undefined);
    const pinnedIds = new Set(pinned.map((e) => e.id));
    const rest = pool.filter((e) => !pinnedIds.has(e.id));
    ordered = [...pinned, ...rest];
  }

  const stages = ordered.map(createStageFromCandidate);
  return {
    tier: stages.length > 0 ? (eligible.length > 0 || explicitOrder ? tier : 'fallback') : 'fallback',
    directive: stages.map((s) => s.id).join(',') || 'none',
    disabled: false,
    stages,
    candidates,
  };
}

/** @param {EvaluateOptions} [options] @returns {Evaluation} */
export function evaluatePolicyGuardPipeline({
  op = 'evaluate-command',
  params = {},
  env = process.env,
  workspaceRoot = null,
  providers = null,
  contractRange = POLICY_GUARD_CONTRACT_RANGE,
  failMode = 'fail-closed',
  includeLocalFallback = true,
  localEvaluator = null,
} = {}) {
  if (op !== 'evaluate-command' && op !== 'evaluate-network') {
    return {
      ok: true,
      contract: POLICY_GUARD_CONTRACT,
      tier: 'validation',
      directive: 'invalid-op',
      shortCircuited: true,
      failClosed: true,
      stages: [],
      verdict: {
        decision: 'deny',
        reason: `Unsupported policy-guard@1 pipeline operation "${op}"`,
        ruleId: null,
        provider: null,
        failClosed: true,
      },
    };
  }

  const plan = resolvePolicyGuardPipeline({
    op,
    env,
    workspaceRoot,
    providers,
    contractRange,
    includeLocalFallback,
    localEvaluator,
  });

  if (plan.disabled) {
    return {
      ok: true,
      contract: POLICY_GUARD_CONTRACT,
      tier: plan.tier,
      directive: plan.directive,
      disabled: true,
      shortCircuited: false,
      failClosed: false,
      stages: [],
      verdict: {
        decision: 'allow',
        reason: null,
        ruleId: null,
        provider: null,
        failClosed: false,
      },
    };
  }

  if (plan.stages.length === 0) {
    const decision = failMode === 'fail-closed' ? 'deny' : 'allow';
    return {
      ok: true,
      contract: POLICY_GUARD_CONTRACT,
      tier: plan.tier,
      directive: plan.directive,
      shortCircuited: false,
      failClosed: failMode === 'fail-closed',
      stages: [],
      verdict: {
        decision,
        reason: failMode === 'fail-closed' ? 'No policy-guard@1 stages available (fail-closed)' : null,
        ruleId: null,
        provider: null,
        failClosed: failMode === 'fail-closed',
      },
    };
  }

  const strategy = new FailFastDenyPipelineStrategy({ failMode });
  return strategy.execute({
    stages: plan.stages,
    op,
    params,
    tier: plan.tier,
    directive: plan.directive,
    env,
  });
}

/** @param {PlanOptions} [options] @returns {GuardExplanation} */
export function explainPolicyGuardPipeline({
  op = 'evaluate-command',
  env = process.env,
  workspaceRoot = null,
  providers = null,
  contractRange = POLICY_GUARD_CONTRACT_RANGE,
  includeLocalFallback = true,
} = {}) {
  const plan = resolvePolicyGuardPipeline({
    op,
    env,
    workspaceRoot,
    providers,
    contractRange,
    includeLocalFallback,
  });
  return {
    ok: true,
    contract: POLICY_GUARD_CONTRACT,
    contractRange,
    spiHome: resolveSpiHome(env),
    winningTier: plan.tier,
    directive: plan.directive,
    disabled: plan.disabled,
    stages: plan.stages.map((s) => ({
      id: s.id,
      contractVersion: s.contractVersion,
      transport: s.transport,
      stage: s.stage,
      features: s.features,
    })),
    candidates: plan.candidates,
  };
}
