import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeClaudePaths, expandBraces, fromCommaGlobs, toAntigravityGlobs, validateGlobSyntax } from '../lib/globs.mjs';

test('nested braces preserve breadth-first order, escapes and literals', () => {
  assert.deepEqual(expandBraces('a{b,{c,d}}').patterns, ['ab','ac','ad']);
  assert.deepEqual(expandBraces('x{y}{a,b}').patterns, ['x{y}a','x{y}b']);
  assert.deepEqual(expandBraces('\\{a,b}').patterns, ['\\{a,b}']);
  assert.deepEqual(expandBraces('a{b\\,c,d}').patterns, ['ab\\,c','ad']);
  assert.deepEqual(fromCommaGlobs(['**/src/a, **/src/a', '**/*.js, , **/{ts,tsx}'], {stripLeadingGlobstar:true}), ['src/a','**/*.js','**/{ts,tsx}']);
  assert.deepEqual(fromCommaGlobs(null), []);
  assert.deepEqual(fromCommaGlobs('a},b\\'), ['a}', 'b\\']);
});

test('limits count UTF-8 bytes and combined paths, with no partial expansion', () => {
  const value = '{é,友}';
  assert.equal(expandBraces(value, {maxBytes:5}).totalBytes,5);
  assert.deepEqual(expandBraces(value, {maxBytes:4}).patterns,[value]);
  assert.equal(expandBraces('{a,b}{c,d}', {maxPatterns:4}).expandedCount,4);
  assert.equal(expandBraces('{a,b}{c,d}', {maxPatterns:3}).exceededBudget,true);
  const full = '{a,b}'.repeat(9);
  assert.equal(analyzeClaudePaths([full,full]).exceededBudget,true);
  assert.equal(analyzeClaudePaths([full+'{a,b}']).errors.length,1);
  assert.equal(toAntigravityGlobs([full+'{a,b}']).errors.length,1);
  assert.equal(analyzeClaudePaths(['{a,b}'+'x'.repeat(1050000),'{c,d}'+'x'.repeat(1050000)]).exceededBudget,true);
});

test('diagnostics distinguish escaped metacharacters, invalid syntax and redundant paths', () => {
  for (const raw of [null,' ','a}','foo[','foo{']) assert.equal(validateGlobSyntax(raw).errors.length,1);
  assert.equal(validateGlobSyntax('[a-z]\\[').errors.length,0);
  assert.equal(validateGlobSyntax('./a\\b').warnings.length,2);
  assert.equal(analyzeClaudePaths(['[','a']).errors.length,1);
  const result = toAntigravityGlobs(['./src/a','/src/a','**/src/a','README']);
  assert.equal(result.globsString,'**/src/a, README');
  assert.equal(result.warnings.length,1);
});
