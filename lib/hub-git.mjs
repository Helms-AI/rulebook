import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {resolveInside} from './config.mjs';
/** @import {CommitResult} from './hub-target-contracts.mjs' */

/** @param {string} dir @returns {boolean} */
export function isGitRepo(dir) {
  return fs.existsSync(path.join(dir, '.git'));
}

/** @param {string} dir @param {string[]} args @param {NodeJS.ProcessEnv} [env] @returns {string} */
export function git(dir, args, env = process.env) {
  return execFileSync('git', args, {
    cwd: dir,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/** @param {string} dir @param {string[]} args @param {NodeJS.ProcessEnv} [env] @returns {string|null} */
export function tryGit(dir, args, env = process.env) {
  try {
    return git(dir, args, env);
  } catch {
    return null;
  }
}

/** @param {unknown} failure @returns {string} */
export function gitFailure(failure) {
  if (failure instanceof Error) {
    if ('stderr' in failure && failure.stderr) return String(failure.stderr).trim() || failure.message;
    return failure.message;
  }
  return String(failure);
}

/** @param {string} hubDir @param {string[]} relFiles @param {string} message @param {NodeJS.ProcessEnv} [env] @returns {CommitResult} */
export function gitAutoCommit(hubDir, relFiles, message, env = process.env) {
  if (!isGitRepo(hubDir)) {
    return { committed: false, reason: 'hub is not a git repository' };
  }
  const existingOrTracked = relFiles.filter((rel) => {
    const abs = resolveInside(hubDir, rel);
    return fs.existsSync(abs) || tryGit(hubDir, ['--literal-pathspecs', 'ls-files', '--error-unmatch', '--', rel], env) !== null;
  });
  if (existingOrTracked.length === 0) {
    return { committed: false, reason: 'no files to stage' };
  }
  try {
    git(hubDir, ['--literal-pathspecs', 'add', '--', ...existingOrTracked], env);
  } catch (err) {
    return { committed: false, warning: `git add failed: ${gitFailure(err)}` };
  }

  try {
    execFileSync('git', ['--literal-pathspecs', 'diff', '--cached', '--quiet', '--', ...existingOrTracked], { cwd: hubDir, env, stdio: 'ignore' });
    return { committed: false, reason: 'no changes to commit' };
  } catch {
    // Staged changes exist — proceed to commit
  }

  try {
    git(hubDir, ['--literal-pathspecs', 'commit', '--only', '-m', message, '--', ...existingOrTracked], env);
    const sha = tryGit(hubDir, ['rev-parse', '--short', 'HEAD'], env);
    return { committed: true, commit: sha, message };
  } catch (err) {
    return {
      committed: false,
      warning: `git commit failed (configure git user.name/user.email if needed): ${gitFailure(err)}`,
    };
  }
}
