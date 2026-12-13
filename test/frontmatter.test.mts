import assert from 'node:assert/strict';
import test from 'node:test';
import { parseFrontmatter, quoteYamlString, serializeFrontmatter, validateRuleFrontmatter } from '../lib/frontmatter.mjs';
import type { MarkdownDocument, ParsedFields } from '../lib/frontmatter-contracts.mjs';

function parse(lines: string): MarkdownDocument {
  return parseFrontmatter('---\n'+lines+'\n---\n\nBody');
}

test('document framing and diagnostics preserve source text', () => {
  assert.equal(parseFrontmatter('Hello').hasFrontmatter, false);
  for (const text of ['---','---\nfoo: true']) {
    const doc = parseFrontmatter(text);
    assert.equal(doc.body, text);
    assert.match(doc.errors.join(' '), /Unclosed/);
  }
  const bom = parseFrontmatter('\uFEFF---\r\nmode: always\r\n---\r\nHello');
  assert.equal(bom.hadBom, true);
  assert.equal(bom.body, 'Hello');
  for (const [text, message] of [
    ['  - foo', /without parent/], ['mode always', /unrecognized/],
    ['x: "', /unclosed double/], ['x: "bad', /unclosed double/],
    ["x: '", /unclosed single/], ["x: 'bad", /unclosed single/],
    ['x: "bad\\q"', /invalid escape/], ['x: [', /unsupported/], ['x: {a}', /unsupported/],
    ['x: *unquoted', /invalid YAML/], ['x: ["unfinished]', /unclosed quote/],
  ] as const) assert.match(parse(text).errors.join(' '),message);
});

test('nested quoting, arrays, comments, blank lines, folded and literal text', () => {
  const doc = parse(`# comment

id: id#hash # comment
description: >
  First

  Second
rationale: |
    one
    two
  dedented
items:
  - 'don''t'
- "a # b"
paths: ["a\\"b", 'c,d', src/*.{mjs,ts}, x}, true, false, null, ~, -4, ,]
empty: []
value: # empty
mode: manual`);
  assert.equal(doc.body,'Body');
  assert.deepEqual(doc.errors.map(e=>e.split(': ').at(-1)), ['unrecognized YAML line "dedented"']);
  assert.deepEqual(doc.data, {id:'id#hash',description:'First Second',rationale:'one\ntwo',
    items:["don't",'a # b'],paths:['a"b','c,d','src/*.{mjs,ts}','x}',true,false,null,null,-4,''],
    empty:[],value:[],mode:'manual'});
  assert.deepEqual(parse('v: [one, two]').data['v'], ['one','two']);
  assert.equal(parse('name: plain # comment').data['name'],'plain');
});

test('serializer preserves explicit key order and protects ambiguous strings', () => {
  assert.equal(quoteYamlString(null),'""');
  for (const value of ['', ' ', 'a ', ' a', 'true','~','0','-1','*','A:B','yes','a\nb','"']) {
    assert.equal(quoteYamlString(value),JSON.stringify(value));
  }
  assert.equal(quoteYamlString('plain'),'plain');
  const data = {mode:'always', priority:-1,locked:false,paths:['false','plain'],description:'hello'};
  const yaml = serializeFrontmatter({...data,nil:null, empty:[],skip:undefined},
    {keyOrder:['absent','skip','description'],alwaysQuoteKeys:new Set(['description','paths'])});
  assert.ok(yaml.startsWith('---\ndescription: "hello"\n'));
  assert.match(yaml,/  - "plain"/);
  assert.deepEqual(parseFrontmatter(yaml).data,data);
  assert.equal(serializeFrontmatter({mode:'always'}),'---\nmode: always\n---\n');
});

test('every canonical constraint diagnoses bad data without rejecting valid options', () => {
  const invalid: ParsedFields[] = [{}, {status:'retired'}, {mode:1},{mode:'bad'},{other:'unknown'}, {id:'A'}, {id:1},
    {description:1},{mode:'manual'}, {mode:'on-demand',description:' '}, {mode:'glob'}, {mode:'glob',paths:[]},
    {mode:'glob',paths:[false,' ']}, {harnesses:[]},{harnesses:'bad'}, {harnesses:['bad',1]},
    {priority:'1'},{priority:1.5},{overrides:false},{overrides:' '},{overrides:'a/../b'},{locked:'true'}];
  for (const entry of invalid) {
    const fields = Object.keys(entry).length ? {mode:'always',...entry} : entry;
    assert.ok(validateRuleFrontmatter(fields,'fixture').errors.length,JSON.stringify(fields));
  }
  for (const mode of ['manual','on-demand','always','glob']) {
    const result = validateRuleFrontmatter({mode,status:mode==='manual'?'deprecated':'active',description:'Example',id:'test-1',paths:['*.ts'],
      harnesses:['codex'],priority:1,overrides:'hub/name/file.md',locked:true});
    assert.deepEqual(result.errors,[]);
    assert.equal(result.warnings.length,mode==='glob'?0:1);
  }
  assert.equal(validateRuleFrontmatter({mode:'glob',paths:['src/**']}).warnings.length,1);
});
