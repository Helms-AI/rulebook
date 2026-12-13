import test from 'node:test';
import assert from 'node:assert/strict';
import {exceedsCoverageFloor} from '../tools/coverage-floor.mts';

test('coverage requires more than 95 percent before rounding and valid counts',()=>{
  for(const covered of [94999,95000,100001,NaN,Infinity,95100.1,-1]){
    assert.equal(exceedsCoverageFloor({covered,total:100000}),false);
  }
  for(const total of [0,-1,NaN,2.5,Infinity]){
    assert.equal(exceedsCoverageFloor({covered:0,total}),false);
  }
  assert.ok(exceedsCoverageFloor({covered:95001,total:100000}));
  assert.ok(exceedsCoverageFloor({covered:1,total:1}));
});
