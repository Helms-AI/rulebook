import assert from 'node:assert/strict';
import test from 'node:test';
import { cmpSemverLite, parseSemverLite, satisfiesRangeLite } from '../lib/spi-version.mjs';

test('SPI priority breaks ties by contract version, including prerelease identifiers', () => {
  const sequence = ['0.0.0','0.0.1','0.1.0','1.0.0-2','1.0.0-11','1.0.0-alpha','1.0.0-alpha.1','1.0.0-beta','1.0.0'];
  for (const [i, left] of sequence.entries()) {
    for (const [j, right] of sequence.entries()) {
      const a = parseSemverLite(left);
      const b = parseSemverLite(right);
      assert.ok(a && b);
      assert.equal(Math.sign(cmpSemverLite(a, b)), Math.sign(i - j), left + ' vs ' + right);
    }
  }
  assert.deepEqual(parseSemverLite(' 1.23.45-rc.2+dev.5 '), {major:1, minor:23, patch:45, pre:['rc','2']});
  for (const invalid of ['', 'v1.0.0','1.0','01.0.0','1.00.0','1.0.00','1.2.3+','1.2.3-']) {
    assert.equal(parseSemverLite(invalid), null);
  }
});

test('contract ranges combine alternatives, compatibility bounds, and explicit prerelease opt-ins', () => {
  for (const [range, pass, fail] of [
    ['^1.2.3', ['1.2.3','1.99.0'], ['1.2.2','2.0.0']],
    ['^0.2.3', ['0.2.3','0.2.99'], ['0.2.2','0.3.0']],
    ['^0.0.3', ['0.0.3'], ['0.0.2','0.0.4']],
    ['~1.2.3', ['1.2.3','1.2.9'], ['1.2.2','1.3.0']],
    ['>=1.0.0 <2.0.0 || =3.0.0', ['1.0.0','1.0.1','3.0.0'], ['0.9.9','2.0.0','3.0.1']],
    ['>1.0.0 <=2.0.0', ['1.0.1','2.0.0'], ['1.0.0','2.0.1']],
    ['|| 1.0.0', ['1.0.0'], ['1.0.1']],
    ['>=1.2.3-alpha', ['1.2.3-beta','1.2.3'], ['1.2.3-1','1.2.4-beta','1.3.3-beta','2.2.3-beta']],
    ['X x *', ['1.0.0'], ['1.2.3-alpha']],
    ['bad', [], ['1.0.0','invalid']],
  ] as const) {
    for (const version of pass) assert.equal(satisfiesRangeLite(version, range), true, version + ' ' + range);
    for (const version of fail) assert.equal(satisfiesRangeLite(version, range), false, version + ' ' + range);
  }
  const parsed = parseSemverLite('1.0.0');
  assert.ok(parsed);
  for (const range of ['','*','1.0.0']) assert.equal(satisfiesRangeLite(parsed, range), true);
});
