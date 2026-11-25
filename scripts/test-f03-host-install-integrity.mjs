import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

test('host install overlap and dependency links are checked before use', () => {
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cortex-f03-install-')));const app=path.join(root,'installed','server');const workspace=path.join(root,'workspace');fs.mkdirSync(app,{recursive:true});fs.mkdirSync(workspace);
 const engine=path.join(root,'installed','engine.js');fs.writeFileSync(engine,'');
 const core=fs.readFileSync('server/cortex-core.mjs','utf8');const start=core.indexOf('function pathContains(');const end=core.indexOf('// The engine receives only host-built sandbox metadata.',start);assert.ok(start>=0&&end>start);
 const context={fs,path,process,__dirname:app,ENGINE_ENTRY:engine,NODE_BIN:'node'};vm.runInNewContext(`${core.slice(start,end)}\nglobalThis.checked={assertTrustedExecutionWorkspace,copyTrustedDependencyTree};`,context);
 const {assertTrustedExecutionWorkspace,copyTrustedDependencyTree}=context.checked;
 assert.equal(assertTrustedExecutionWorkspace(workspace),fs.realpathSync(workspace));
 assert.throws(()=>assertTrustedExecutionWorkspace(path.join(root,'installed')),/工作区/);
 const source=path.join(root,'dependency');fs.mkdirSync(source);fs.writeFileSync(path.join(source,'real.js'),'safe');fs.symlinkSync('real.js',path.join(source,'alias.js'));
 const safe=path.join(root,'safe-copy');copyTrustedDependencyTree(source,safe);assert.equal(fs.readFileSync(path.join(safe,'alias.js'),'utf8'),'safe');assert.equal(fs.lstatSync(path.join(safe,'alias.js')).isSymbolicLink(),false);
 const outside=path.join(root,'outside.js');fs.writeFileSync(outside,'outside');fs.symlinkSync(outside,path.join(source,'escape.js'));
 assert.throws(()=>copyTrustedDependencyTree(source,path.join(root,'bad-copy')),/安装目录外/);assert.equal(fs.existsSync(path.join(root,'bad-copy')),false);
});
