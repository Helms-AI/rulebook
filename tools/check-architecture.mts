import {readdirSync,readFileSync} from 'node:fs';
import {relative,resolve,sep} from 'node:path';
import ts from 'typescript';

const directories=['lib','scripts'];
const config=ts.readConfigFile('tsconfig.json',ts.sys.readFile);
if(config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText,' '));
const options=ts.parseJsonConfigFileContent(config.config,ts.sys,'.').options;
const inventory=directories.flatMap(dir=>readdirSync(dir,{recursive:true,encoding:'utf8'})
  .filter(file=>!file.startsWith('compiled'+sep) && /\.m(js|ts)$/.test(file))
  .map(file=>resolve(dir,file)));
const sources=new Set(inventory);
const imports=new Map<string,Set<string>>();
const failures=new Set<string>();
const leaves=new Set(['harness-registry','adapters','frontmatter','journal','globs','transaction',
  'spi-dispatch','simulation','governance','config','config-decode','spi-directory','spi-discovery',
  'hub-decode','hub-manifest','hub-packs','watcher','spi-version','spi-decode','spi-registration','policy','transports/bridge','transports/provider-decode','transports/snapshot']);
const coordinators=new Set(['compiler','dashboard','mcp','hub']);
function label(file:string):string {
  return relative(resolve('lib'),file).split(sep).join('/').replace(/\.m(js|ts)$/,'');
}
let resolved=0;
for(const file of inventory){
  const links=new Set<string>();
  imports.set(file,links);
  const text=readFileSync(file,'utf8');
  const parsed=ts.createSourceFile(file,text,ts.ScriptTarget.Latest,true);
  function inspect(node:ts.Node):void {
    const specifier=ts.isImportDeclaration(node)||ts.isExportDeclaration(node) ? node.moduleSpecifier :
      ts.isCallExpression(node) && node.expression.kind===ts.SyntaxKind.ImportKeyword ? node.arguments[0] :
      ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined;
    if(specifier && ts.isStringLiteral(specifier) && specifier.text.startsWith('.')){
      const path=ts.resolveModuleName(specifier.text,file,options,ts.sys).resolvedModule?.resolvedFileName;
      if(!path) failures.add('Unresolved '+label(file)+' -> '+specifier.text);
      else {
        resolved++;
        if(sources.has(path) && !path.endsWith('.d.mts') && !file.endsWith('.d.mts') && !ts.isImportTypeNode(node) &&
          !(ts.isImportDeclaration(node) && node.importClause?.isTypeOnly) && !(ts.isExportDeclaration(node) && node.isTypeOnly)) links.add(path);
      }
    }
    ts.forEachChild(node,inspect);
  }
  inspect(parsed);
  // JSDoc imports live in comment trivia, outside the runtime syntax tree.
  for(const block of text.matchAll(/\/\*\*[\s\S]*?\*\//g)){
    for(const match of block[0].matchAll(/(?:@import[^;]*?from\s*|import\(\s*)['"](\.[^'"]+)['"]/g)){
      const ref=match[1];
      if(!ref) continue;
      if(ts.resolveModuleName(ref,file,options,ts.sys).resolvedModule) resolved++;
      else failures.add('Unresolved JSDoc '+label(file)+' -> '+ref);
    }
  }
}
const complete=new Set<string>();
const active=new Set<string>();
function visit(file:string):void {
  if(complete.has(file)) return;
  if(active.has(file)){
    failures.add('Cycle '+[...active,file].map(label).join(' -> '));
    return;
  }
  active.add(file);
  for(const target of imports.get(file) ?? []){
    if(leaves.has(label(file)) && coordinators.has(label(target))) failures.add('Prohibited '+label(file)+' -> '+label(target));
    visit(target);
  }
  active.delete(file);
  complete.add(file);
}
inventory.forEach(visit);
if(failures.size) throw new Error([...failures].join('\n'));
console.log('Architecture check passed for '+inventory.length+' files and '+resolved+' resolved imports');
