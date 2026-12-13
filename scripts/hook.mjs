#!/usr/bin/env node
// Unified lifecycle hook runner for Claude Code (hooks/hooks.json) and Google Antigravity (hooks.json):
//   - session-start: idempotent global + workspace bootstrap & drift auto-absorb (fail-open)
//   - post-tool:     detects direct edits to native harness files -> auto-absorbs + notifies user (fail-open)
//   - pre-tool:      deterministic Policy Guard via policy-guard@1 SPI pipeline (fail-closed)
// session-start and post-tool also print the hub rule updates this terminal has not shown yet
// (one line each) and start the shared check for hub changes when it is due. Both read local
// files only, so they add no network wait to a hook.
import fs from 'node:fs';
import path from 'node:path';
import { absorbHarnessChanges } from '../lib/adopt.mjs';
import { classifyHarnessFile } from '../lib/adapters.mjs';
import { bootstrapRulebook } from '../lib/bootstrap.mjs';
import { resolveHarnessHomes, resolveRepoRoot } from '../lib/config.mjs';
import { onLifecycleEvent } from '../lib/hub-fanout.mjs';
import { evaluateLifecycleNudge, isGitRuleRelevantCommand } from '../lib/nudges.mjs';
import {
  evaluateCommandAgainstPolicies,
  evaluateNetworkAgainstPolicies,
  loadEffectivePolicies,
} from '../lib/policy.mjs';
import { evaluatePolicyGuardPipeline } from '../lib/spi-port.mjs';

function parseCliArgs(argv = process.argv.slice(2)) {
  const [event, ...rest] = argv;
  let harness = 'claude';
  const hIdx = rest.indexOf('--harness');
  if (hIdx !== -1 && rest[hIdx + 1]) harness = rest[hIdx + 1];
  return { event, harness };
}

function readStdinSafe() {
  try {
    if (process.stdin.isTTY) return '';
    return fs.readFileSync(0, 'utf8').trim();
  } catch {
    return '';
  }
}

function parseHookInput({ strict = false } = {}) {
  const raw = readStdinSafe();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (err) {
    if (strict) {
      throw new Error(`Invalid hook JSON payload: ${err.message}`);
    }
    return {};
  }
}

function emitContext(harness, eventName, text, userLines = []) {
  const combined = [text, ...userLines].filter(Boolean).join('\n');
  if (!combined) return;
  if (harness === 'claude') {
    process.stdout.write(
      `${JSON.stringify({
        // systemMessage is shown to the person; additionalContext goes to the model.
        ...(userLines.length > 0 ? { systemMessage: userLines.join('\n') } : {}),
        hookSpecificOutput: {
          hookEventName: eventName,
          additionalContext: combined,
        },
      })}\n`,
    );
  } else {
    process.stdout.write(`${combined}\n`);
  }
}

// Hub rule updates this terminal has not shown yet. Advisory: any failure yields no lines.
function hubUpdateLines(point, repoRoot, payload) {
  if (process.env.RULEBOOK_NO_HUB_NOTICES === '1') return [];
  try {
    const sessionId = payload.session_id || payload.sessionId || payload.conversation_id || null;
    return onLifecycleEvent({
      point,
      repoRoot,
      terminalId: sessionId ? `session-${sessionId}` : `hook-${process.ppid}`,
      channel: 'user',
      minIntervalMs: 0,
    }).lines;
  } catch {
    return [];
  }
}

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
      op === 'evaluate-command'
        ? evaluateCommandAgainstPolicies(params.command, loaded.policies)
        : op === 'evaluate-network'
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

function main({ event, harness }) {
  const payload = parseHookInput({ strict: event === 'pre-tool' });
  const cwd = payload.cwd || process.cwd();
  const repoRoot = resolveRepoRoot(cwd);

  if (event === 'session-start') {
    const isGit = fs.existsSync(path.join(repoRoot, '.git'));
    const messages = [];
    if (process.env.RULEBOOK_NO_AUTO_BOOTSTRAP !== '1') {
      const res = bootstrapRulebook({
        scope: 'both',
        repoRoot: isGit ? repoRoot : null,
        auto: true,
      });
      const nudge = evaluateLifecycleNudge({
        point: 'session-start',
        repoRoot: isGit ? repoRoot : null,
      });
      messages.push(...[res.notification, nudge.shouldNudge ? nudge.text : null].filter(Boolean));
    }
    // After the bootstrap, so the first look takes the freshly synced rules as its starting point.
    const hubLines = isGit ? hubUpdateLines('session-start', repoRoot, payload) : [];
    emitContext(harness, 'SessionStart', messages.join('\n'), hubLines);
    return;
  }

  if (event === 'post-tool') {
    const toolName = String(payload.tool_name || payload.tool || '').toLowerCase();
    const input = payload.tool_input || payload.input || {};
    const cmd = input.command || input.CommandLine || null;
    const hubLines = hubUpdateLines('post-tool', repoRoot, payload);

    if (cmd && (toolName === '' || toolName.includes('bash') || toolName.includes('command') || toolName.includes('shell'))) {
      const gitNudge = isGitRuleRelevantCommand(String(cmd))
        ? evaluateLifecycleNudge({
            point: 'post-git-command',
            repoRoot,
            command: String(cmd),
          })
        : null;
      emitContext(harness, 'PostToolUse', gitNudge?.shouldNudge && gitNudge.text ? gitNudge.text : '', hubLines);
      return;
    }

    const target = input.file_path || input.Path || input.path || input.TargetFile || null;
    if (!target || typeof target !== 'string') {
      emitContext(harness, 'PostToolUse', '', hubLines);
      return;
    }
    const homes = resolveHarnessHomes();
    const info = classifyHarnessFile(target, { repoRoot, harnessHomes: homes });
    const messages = [];
    if (info) {
      const res = absorbHarnessChanges({
        scope: info.scope,
        repoRoot: info.scope === 'project' ? repoRoot : null,
        targetFiles: [target],
      });
      if (res.notification) messages.push(res.notification);
    }
    const editNudge = evaluateLifecycleNudge({
      point: 'post-edit',
      repoRoot,
      editedFile: target,
    });
    if (editNudge.shouldNudge && editNudge.text) {
      messages.push(editNudge.text);
    }
    emitContext(harness, 'PostToolUse', messages.join('\n'), hubLines);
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
    if (!op) return;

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
  main({ event, harness });
} catch (err) {
  if (event === 'pre-tool') {
    // PreToolUse MUST fail closed so unexpected hook/provider errors never silently allow unsafe actions
    emitPreToolDecision(harness, 'deny', `PreToolUse hook failed closed: ${err?.message || String(err)}`);
    process.exit(0);
  }
  // SessionStart & PostToolUse fail open on unexpected internal errors to avoid deadlocking sessions
  process.exit(0);
}
