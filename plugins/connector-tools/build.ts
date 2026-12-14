import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {writeNotices} from '../../scripts/third-party-notices.mjs';
import {makeDefinitions} from '../make/native/definition.ts';
import {powerDefinitions} from '../power-automate/native/definition.ts';
import {workatoDefinition} from '../workato/native/definition.ts';

function file(root:string,path:string,value:string|object) {
  const output=join(root,path);
  mkdirSync(dirname(output),{recursive:true});
  writeFileSync(output,typeof value==='string'?value:JSON.stringify(value,null,2)+'\n');
}

function compile(root:string,entries:string[]) {
  execFileSync(process.execPath,['node_modules/typescript/bin/tsc','--strict','--noUncheckedIndexedAccess','--skipLibCheck',
    '--module','CommonJS','--moduleResolution','node','--target','ES2022','--types','node','--rewriteRelativeImportExtensions',
    '--rootDir','plugins','--outDir',join(root,'dist'),...entries.map(entry=>'plugins/'+entry)],{stdio:'inherit'});
}

function zip(root:string,output:string) {
  execFileSync('python3',['-c',
    `import pathlib,sys,zipfile
root=pathlib.Path(sys.argv[1])
with zipfile.ZipFile(sys.argv[2],'w',zipfile.ZIP_DEFLATED) as archive:
 for path in sorted(root.rglob('*')):
  if path.is_file():
   archive.writestr(zipfile.ZipInfo(path.relative_to(root).as_posix()),path.read_bytes(),zipfile.ZIP_DEFLATED)
`,root,output],{stdio:'inherit'});
}

function buildMake(root:string) {
  const app=makeDefinitions();
  file(root,'base.imljson',app.base);
  file(root,'connections/taskcupOAuth/api.imljson',app.connection.communication);
  file(root,'connections/taskcupOAuth/parameters.imljson',app.connection.parameters);
  file(root,'connections/taskcupOAuth/scope.imljson',JSON.stringify(app.connection.defaultScope,null,2));
  const modules=[];
  const webhooks=[];
  for (const item of Object.values(app.modules)) {
    const {communication,parameters,outputInterface,...metadata}=item;
    file(root,`modules/${item.name}/api.imljson`,communication);
    file(root,`modules/${item.name}/expect.imljson`,JSON.stringify(parameters,null,2));
    file(root,`modules/${item.name}/interface.imljson`,JSON.stringify(outputInterface,null,2));
    modules.push(metadata);
  }
  for (const item of Object.values(app.webhooks)) {
    const {attach,detach,communication,parameters,module,...metadata}=item;
    const path='webhooks/'+item.name;
    file(root,path+'/api.imljson',communication);
    file(root,path+'/parameters.imljson',JSON.stringify(parameters,null,2));
    file(root,path+'/attach.imljson',attach);
    file(root,path+'/detach.imljson',detach);
    const {outputInterface,...triggerModule}=module;
    file(root,`modules/${item.name}/interface.imljson`,JSON.stringify(outputInterface,null,2));
    modules.push(triggerModule);
    webhooks.push(metadata);
  }
  file(root,'app.json',{name:'taskcup',label:'Taskcup',version:1,connection:{name:'taskcupOAuth',type:'oauth2'},modules,webhooks});
}

const n8nPackage={name:'n8n-nodes-taskcup',version:'1.0.0'};
const builders:Record<string,(root:string)=>void>={
  zapier(root){
    compile(root,['zapier/native/index.ts']);
    file(root,'index.js',"module.exports = require('./dist/zapier/native/index.js').createZapierApp(require('zapier-platform-core').version);\n");
    file(root,'package.json',{name:'taskcup-zapier',version:'1.0.0',private:true,main:'index.js',engines:{node:'>=22'},dependencies:{'zapier-platform-core':'^18.0.0'}});
  },
  make:buildMake,
  n8n(root){
    const path='n8n/native/';
    const nodes=['Taskcup.node','TaskcupTrigger.node'];
    const credential='TaskcupOAuth2Api.credentials';
    compile(root,[...nodes,credential].map(name=>path+name+'.ts'));
    file(root,'package.json',{...n8nPackage,description:'Taskcup issues and project events',
      keywords:['n8n-community-node-package'],files:['dist','LICENSE-MIT.txt','THIRD-PARTY-NOTICES.txt'],engines:{node:'>=22'},
      n8n:{n8nNodesApiVersion:1,credentials:[`dist/${path}${credential}.js`],nodes:nodes.map(name=>`dist/${path}${name}.js`)},
    });
  },
  workato(root) {file(root,'connector.rb',workatoDefinition());},
  'power-automate'(root){
    const definition=powerDefinitions(process.env.TASKCUP_CONNECTOR_ORIGIN || 'https://taskcup.example.invalid',
      process.env.TASKCUP_CONNECTOR_BROKER_ORIGIN || 'https://oauth-broker.example.invalid',process.env.TASKCUP_CONNECTOR_CLIENT_ID??'');
    file(root,'apiDefinition.swagger.json',definition.definition);
    file(root,'apiProperties.json',definition.properties);
    compile(root,['power-automate/native/serve.ts']);
    file(root,'package.json',{name:'taskcup-power-platform-oauth-relay',version:'1.0.0',private:true,engines:{node:'>=22'},
      scripts:{start:'node dist/power-automate/native/serve.js'},
    });
  },
};

const selected=process.env.PLUGIN;
const targets=selected?[selected]:Object.keys(builders);
const output=resolve(process.env.CONNECTOR_OUTPUT??'/connector-output');
for (const name of targets) if (!Object.hasOwn(builders,name)) throw Error(`Unknown connector: ${name}`);
mkdirSync(output,{recursive:true});
for (const name of targets) {
  const staging=mkdtempSync(join(tmpdir(),'taskcup-connector-'));
  const archives=mkdtempSync(join(output,'.connector-'));
  try {
    builders[name]!(staging);
    writeNotices(process.cwd(),staging,{traverse:false,plugin:true});
    const artifact=name==='n8n'?`${n8nPackage.name}-${n8nPackage.version}.tgz`:name+'-connector.zip';
    if (name==='n8n') execFileSync('npm',['pack',staging,'--ignore-scripts','--offline','--pack-destination',archives],{stdio:'inherit'});
    else zip(staging,join(archives,artifact));
    renameSync(join(archives,artifact),join(output,artifact));
    process.stdout.write(artifact+'\n');
  } finally {
    rmSync(staging,{recursive:true,force:true});
    rmSync(archives,{recursive:true,force:true});
  }
}
