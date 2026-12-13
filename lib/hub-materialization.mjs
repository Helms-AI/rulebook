import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {resolveInside} from './config.mjs';
import {commitDurably} from './journal.mjs';
/** @import {DiffInput,HubDiff,Batch} from './hub-materialization-contracts.mjs' */
/** @import {FileBody} from './transaction-contracts.mjs' */

/** @param {string} text @returns {string} */
function sha256(text) {
  return createHash('sha256').update(text,'utf8').digest('hex');
}

/** @param {DiffInput} input @returns {HubDiff} */
export function planHubChanges({targetRulesRoot,desiredFiles,prevFilesMap,force}) {
  /** @type {Map<string,FileBody>} */
  const originals = new Map();
  /** @type {Map<string,FileBody>} */
  const changes = new Map();
  const added = [];
  const updated = [];
  const unchanged = [];
  const pruned = [];
  const conflicts = [];
  const lockedTampered = [];

  for (const [matRel, item] of desiredFiles.entries()) {
    const abs = resolveInside(targetRulesRoot, matRel);
    if (!fs.existsSync(abs)) {
      originals.set(abs,null);
      changes.set(abs,item.content);
      added.push(matRel);
      continue;
    }
    const original = fs.readFileSync(abs, 'utf8');
    originals.set(abs,original);
    const existing = original.replace(/\r\n/g, '\n');
    const existingSha = sha256(existing);
    if (existingSha === item.sha) {
      unchanged.push(matRel);
      continue;
    }
    const prevEntry = prevFilesMap[matRel];
    const lockedSha = prevEntry?.sha256;
    if (lockedSha && existingSha !== lockedSha) {
      if (item.locked || prevEntry?.locked) {
        const msg = `${matRel}: locked hub rule was modified locally (marked locked: true in hub "${item.originHub}"; pass --force to restore from hub)`;
        lockedTampered.push(msg);
        if (!force) {
          conflicts.push(msg);
          continue;
        }
      } else if (!force) {
        conflicts.push(
          `${matRel}: pulled hub rule was edited locally (push upstream via hub_store or move customization into a local override rule with "overrides: ${matRel}", or pass --force)`,
        );
        continue;
      }
    }
    changes.set(abs,item.content);
    updated.push(matRel);
  }

  // Prune previously locked files that are no longer subscribed/inherited
  for (const oldMatRel of Object.keys(prevFilesMap)) {
    if (desiredFiles.has(oldMatRel)) continue;
    const abs = resolveInside(targetRulesRoot, oldMatRel);
    if (!fs.existsSync(abs)) continue;
    const original = fs.readFileSync(abs, 'utf8');
    originals.set(abs,original);
    const existingSha = sha256(original.replace(/\r\n/g, '\n'));
    const lockedSha = prevFilesMap[oldMatRel]?.sha256;
    if (lockedSha && existingSha !== lockedSha && !force) {
      conflicts.push(
        `${oldMatRel}: unsubscribed hub rule has local edits (refusing to delete without --force)`,
      );
      continue;
    }
    changes.set(abs,null);
    pruned.push(oldMatRel);
  }

  return {added,updated,unchanged,pruned,conflicts,lockedTampered,originals,changes};
}

/** @param {Batch} batch @returns {void} */
export function commitHubChanges({location,diff,lockFile,before,after,onWrite}) {
  if (diff.conflicts.length) throw new Error(diff.conflicts.join('\n'));
  const desired = new Map(diff.changes);
  const originals = new Map(diff.originals);
  if (before !== after) {
    desired.set(lockFile,after);
    originals.set(lockFile,before);
  }
  commitDurably(location,desired,originals,onWrite);
}
