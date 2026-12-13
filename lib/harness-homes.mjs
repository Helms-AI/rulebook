import os from 'node:os';
import path from 'node:path';
/** @import {Homes} from './config-contracts.mjs' */

/** Explicit overrides take precedence over provider paths and platform defaults.
 * @param {NodeJS.ProcessEnv} env
 * @param {(id:keyof Homes)=>string|null} [fromSpi]
 * @returns {Homes}
 */
export function resolveLocalHomes(env, fromSpi = () => null) {
  const home = path.resolve(env['HOME'] || env['USERPROFILE'] || os.homedir());
  return {
    claude: path.resolve(env['CLAUDE_CONFIG_DIR'] || fromSpi('claude') || path.join(home, '.claude')),
    codex: path.resolve(env['CODEX_HOME'] || fromSpi('codex') || path.join(home, '.codex')),
    antigravity: path.resolve(env['GEMINI_CONFIG_DIR'] || fromSpi('antigravity') || path.join(home, '.gemini', 'config')),
    cursor: path.resolve(env['CURSOR_CONFIG_DIR'] || fromSpi('cursor') || path.join(home, '.cursor')),
    copilot: path.resolve(env['COPILOT_CONFIG_DIR'] || fromSpi('copilot') || path.join(home, '.copilot')),
    windsurf: path.resolve(env['WINDSURF_CONFIG_DIR'] || fromSpi('windsurf') || path.join(home, '.codeium', 'windsurf')),
  };
}
