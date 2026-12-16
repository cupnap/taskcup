import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import ts from 'typescript';

test('only rejectedRecord creates invalid-record problems',()=>{
  const root=join(__dirname,'../src/modules/peer-sync');
  const violations:string[]=[];
  for (const path of readdirSync(root,{recursive:true,encoding:'utf8'})) {
    if (!path.endsWith('.ts')) continue;
    const source=ts.createSourceFile(path,readFileSync(join(root,path),'utf8'),ts.ScriptTarget.Latest,true);
    function visit(node:ts.Node) {
      if (path==='project-reports.ts' && ts.isFunctionDeclaration(node) && node.name?.text==='rejectedRecord') return;
      if (ts.isStringLiteralLike(node) && node.text==='invalid-record')
        violations.push(path+':'+(source.getLineAndCharacterOfPosition(node.getStart()).line+1));
      ts.forEachChild(node,visit);
    }
    visit(source);
  }
  assert.deepEqual(violations,[]);
});
