#!/usr/bin/env node
// Unified lifecycle hook runner for Claude Code (hooks/hooks.json) and Google Antigravity (hooks.json):
//   - session-start: idempotent global + workspace bootstrap & drift auto-absorb (fail-open)
//   - post-tool:     detects direct edits to native harness files -> auto-absorbs + notifies user (fail-open)
//   - pre-tool:      deterministic Policy Guard via policy-guard@1 SPI pipeline (fail-closed)
import fs from 'node:fs';
import path from 'node:path';
import { absorbHarnessChanges } from '../lib/adopt.mjs';
import { classifyHarnessFile } from '../lib/adapters.mjs';
import { bootstrapRulebook } from '../lib/bootstrap.mjs';
import { resolveHarnessHomes, resolveRepoRoot } from '../lib/config.mjs';
import { evaluateLifecycleNudge, isGitRuleRelevantCommand } from '../lib/nudges.mjs';
import {
  evaluateCommandAgainstPolicies,
  evaluateNetworkAgainstPolicies,
  loadEffectivePolicies,
} from '../lib/policy.mjs';
import { evaluatePolicyGuardPipeline } from '../lib/spi-port.mjs';

import {configShape,configText} from '../lib/config-decode.mjs';
/** @import * as H from '../lib/hook-contracts.mjs' */
/** @import {Evaluator,Evaluation,Decision} from '../lib/guard-contracts.mjs' */
const toolInput=configShape({
  command:configText,CommandLine:configText,url:configText,Url:configText,method:configText,
  file_path:configText,Path:configText,path:configText,TargetFile:configText,
});
/** @type {import('../lib/config-contracts.mjs').Decoder<H.Event>} */
const validEvent=configShape({cwd:configText,tool:configText,tool_name:configText,tool_input:toolInput,input:toolInput});

/** @param {string[]} [argv] @returns {H.Arguments} */
function parseCliArgs(argv = process.argv.slice(2)) {
  const [event="", ...rest] = argv;
  let harness = 'claude';
  const hIdx = rest.indexOf('--harness');
  if (hIdx !== -1) harness = rest[hIdx + 1] || harness;
  return { event, harness };
}

/** @returns {Promise<string>} */
async function readHookInput() {
  if (process.stdin.isTTY) return '';
  process.stdin.setEncoding('utf8');
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text.trim();
}

/** @param {H.ParseOptions} [options] @returns {Promise<H.Event>} */
async function parseHookInput({ strict = false } = {}) {
  const raw = await readHookInput();
  if (!raw) return {};
  try {
    /** @type {unknown} */
    const data=JSON.parse(raw);
    if(!validEvent(data)) throw new Error('Unexpected hook fields');
    return data;
  } catch (err) {
    if (strict) {
      throw new Error(`Invalid hook JSON payload: ${err instanceof Error ? err.message : String(err)}`);
    }
    return {};
  }
}

/** @param {string} harness @param {string} eventName @param {string} text @returns {void} */
function emitContext(harness, eventName, text) {
  if (!text) return;
  if (harness === 'claude') {
    process.stdout.write(
      `${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: eventName,
          additionalContext: text,
        },
      })}\n`,
    );
  } else {
    process.stdout.write(`${text}\n`);
  }
}

/** @param {string} harness @param {Decision|'prompt'} decision @param {string} reason @returns {void} */
function emitPreToolDecision(harness, decision, reason) {
  const normalized = decision === 'prompt' ? 'ask' : decision;
  if (normalized !== 'deny' && normalized !== 'ask') return;
  if (harness === 'claude') {
    process.stdout.write(
      `${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: normalized,
          permissionDecisionReason: reason,
        },
      })}\n`,
    );
  } else {
    process.stdout.write(`${JSON.stringify({ decision: normalized, reason })}\n`);
  }
}

/** @param {string} repoRoot @returns {Evaluator} */
function createLocalPolicyEvaluator(repoRoot) {
  return (op, params) => {
    const loaded = loadEffectivePolicies({ repoRoot });
    if (loaded.errors.length > 0) {
      throw new Error(`Failed to load canonical policies: ${loaded.errors.join('; ')}`);
    }
    if (loaded.policies.length === 0) {
      return { decision: 'allow', reason: null, ruleId: null };
    }
    const evalRes =
      op === 'evaluate-command' && params.command
        ? evaluateCommandAgainstPolicies(params.command, loaded.policies)
        : op === 'evaluate-network' && params.url
          ? evaluateNetworkAgainstPolicies(params.url, loaded.policies)
          : null;
    if (!evalRes || !evalRes.matched) {
      return { decision: 'allow', reason: null, ruleId: null };
    }
    const topMatch = evalRes.matches.find((m) => m.decision === evalRes.decision) || evalRes.matches[0];
    const mappedDecision = evalRes.decision === 'prompt' ? 'ask' : evalRes.decision === 'default' ? 'allow' : evalRes.decision;
    return {
      decision: mappedDecision,
      reason: topMatch?.justification || null,
      ruleId: topMatch?.policyId || null,
    };
  };
}

/** @param {Evaluation['verdict']} verdict @returns {string} */
function formatPreToolReason(verdict) {
  if (verdict.failClosed) {
    return verdict.reason || 'Policy guard pipeline failed closed';
  }
  if (verdict.provider === 'rulebook-execpolicy' && verdict.ruleId) {
    return verdict.reason
      ? `Rulebook policy "${verdict.ruleId}": ${verdict.reason}`
      : `Rulebook policy "${verdict.ruleId}" enforced decision "${verdict.decision}"`;
  }
  if (verdict.reason) {
    return verdict.provider ? `[${verdict.provider}] ${verdict.reason}` : verdict.reason;
  }
  return `Policy guard "${verdict.provider || 'policy-guard@1'}" enforced decision "${verdict.decision}"`;
}

/** @param {H.Arguments} args @returns {Promise<void>} */
async function main({ event, harness }) {
  const payload = await parseHookInput({ strict: event === 'pre-tool' });
  const cwd = payload.cwd || process.cwd();
  const repoRoot = resolveRepoRoot(cwd);

  if (event === 'session-start') {
    if (process.env['RULEBOOK_NO_AUTO_BOOTSTRAP'] === '1') return;
    const isGit = fs.existsSync(path.join(repoRoot, '.git'));
    const res = bootstrapRulebook({
      scope: 'both',
      repoRoot: isGit ? repoRoot : null,
      auto: true,
    });
    const nudge = evaluateLifecycleNudge({
      point: 'session-start',
      repoRoot: isGit ? repoRoot : null,
    });
    const messages = ['notification' in res ? res.notification : null, nudge.shouldNudge ? nudge.text : null].filter(Boolean);
    if (messages.length > 0) emitContext(harness, 'SessionStart', messages.join('\n'));
    return;
  }

  if (event === 'post-tool') {
    const toolName = String(payload.tool_name || payload.tool || '').toLowerCase();
    const input = payload.tool_input || payload.input || {};
    const cmd = input.command || input.CommandLine || null;

    if (cmd && (toolName === '' || toolName.includes('bash') || toolName.includes('command') || toolName.includes('shell'))) {
      if (!isGitRuleRelevantCommand(String(cmd))) return;
      const gitNudge = evaluateLifecycleNudge({
        point: 'post-git-command',
        repoRoot,
        command: String(cmd),
      });
      if (gitNudge.shouldNudge && gitNudge.text) {
        emitContext(harness, 'PostToolUse', gitNudge.text);
      }
      return;
    }

    const target = input.file_path || input.Path || input.path || input.TargetFile || null;
    if (!target || typeof target !== 'string') return;
    const homes = resolveHarnessHomes();
    const info = classifyHarnessFile(target, { repoRoot, harnessHomes: homes });
    const messages = [];
    if (info) {
      const res = absorbHarnessChanges({
        scope: info.scope,
        repoRoot: info.scope === 'project' ? repoRoot : null,
        targetFiles: [target],
      });
      if ('notification' in res && res.notification) messages.push(res.notification);
    }
    const editNudge = evaluateLifecycleNudge({
      point: 'post-edit',
      repoRoot,
      editedFile: target,
    });
    if (editNudge.shouldNudge && editNudge.text) {
      messages.push(editNudge.text);
    }
    if (messages.length > 0) emitContext(harness, 'PostToolUse', messages.join('\n'));
    return;
  }

  if (event === 'pre-tool') {
    const toolName = String(payload.tool_name || payload.tool || '').toLowerCase();
    const input = payload.tool_input || payload.input || {};
    const cmd = input.command || input.CommandLine || null;
    const url = input.url || input.Url || null;

    let op = null;
    let params = null;
    if (cmd && (toolName === '' || toolName.includes('bash') || toolName.includes('command') || toolName.includes('shell'))) {
      op = 'evaluate-command';
      params = { command: String(cmd), cwd, harness };
    } else if (url && (toolName.includes('fetch') || toolName.includes('web') || toolName.includes('url'))) {
      op = 'evaluate-network';
      params = { url: String(url), method: String(input.method || 'GET'), harness };
    }
    if (!op || !params) return;

    const pipelineRes = evaluatePolicyGuardPipeline({
      op,
      params,
      workspaceRoot: repoRoot,
      failMode: 'fail-closed',
      localEvaluator: createLocalPolicyEvaluator(repoRoot),
    });

    const verdict = pipelineRes?.verdict;
    if (!verdict || !['allow', 'ask', 'deny'].includes(verdict.decision)) {
      emitPreToolDecision(harness, 'deny', 'Policy guard pipeline returned no valid verdict (fail-closed)');
      return;
    }

    if (verdict.decision === 'deny' || verdict.decision === 'ask') {
      emitPreToolDecision(harness, verdict.decision, formatPreToolReason(verdict));
    }
  }
}

const { event, harness } = parseCliArgs();
try {
  await main({ event, harness });
} catch (err) {
  if (event === 'pre-tool') {
    // PreToolUse MUST fail closed so unexpected hook/provider errors never silently allow unsafe actions
    emitPreToolDecision(harness, 'deny', `PreToolUse hook failed closed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 0;
  }
  // SessionStart & PostToolUse fail open on unexpected internal errors to avoid deadlocking sessions
  process.exitCode = 0;
}
