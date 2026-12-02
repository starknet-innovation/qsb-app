#!/usr/bin/env node
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, cpSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
process.chdir(root);
const network = process.argv.find(x=>x.startsWith('--network='))?.split('=')[1];
if (network !== 'mainnet') throw Error('Set --network=mainnet');
const commit = execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
const clean = !execFileSync('git',['status','--porcelain'],{encoding:'utf8'}).trim();
if (!clean && !process.argv.includes('--allow-dirty')) throw Error('Commit changes first; --allow-dirty is for local validation only and cannot pass the Terraform release gate.');
const model = readFileSync('src/lib/model.ts','utf8');
if (!/mainnetEnabled:\s*false/.test(model)) throw Error('Source must keep mainnet disabled by default; use the deployment switch');
// These are the reviewed local preparation/build tools, never downloaded setup scripts.
execFileSync('npm',['run','vendor'],{stdio:'inherit'});
execFileSync('npm',['run','build'],{stdio:'inherit',env:{...process.env,VITE_QSB_NETWORK:network,QSB_NETWORK:network}});
const out = path.join(root,'terraform/.build');
rmSync(out,{recursive:true,force:true});mkdirSync(out,{recursive:true});
cpSync('dist',path.join(out,'frontend'),{recursive:true});
// The webhook dispatcher is its own small bundle: it doesn't contain the coordinator or the API.
for (const [name,entry] of [['api','server/lambda.ts'],['coordinator','server/coordinator.ts'],['webhooks','server/webhook-dispatcher.ts']]) {
  mkdirSync(path.join(out,name));
  await build({entryPoints:[entry],outfile:path.join(out,name,'index.js'),bundle:true,platform:'node',target:'node22',format:'cjs',minify:true,define:{'import.meta.env':'undefined'},logLevel:'warning'});
}
execFileSync('node',[path.join(root,'consensus/build.mjs'),path.join(out,'api/native')],{stdio:'inherit'});
execFileSync('node',[path.join(root,'consensus/test-linux.mjs'),path.join(out,'api/native')],{stdio:'inherit'});
execFileSync('python3',[path.join(root,'terraform/scripts/zip.py'),out],{stdio:'inherit'});
const walk=(dir,prefix='')=>readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(dir,e.name),prefix+e.name+'/'):[prefix+e.name]);
const frontendFiles=walk(path.join(out,'frontend')).sort();
// The one servable solver release: the upstream grinder at the pinned commit (src/pqb-core/provenance.json).
// buildIdentities refuses an ID the bundled registry doesn't hold. The formula is server/grinder-identifiers.json's,
// as in terraform/data.tf and scripts/generate-solver-registry.mjs.
const ids = JSON.parse(readFileSync('server/grinder-identifiers.json','utf8'));
const solverId = ids.releaseIdPrefix + JSON.parse(readFileSync('src/pqb-core/provenance.json','utf8')).commit.slice(0,ids.releaseIdCommitLength);
const files={};
for(const n of ['api.zip','coordinator.zip','webhooks.zip',...frontendFiles.map(n=>'frontend/'+n)]) files[n]=createHash('sha256').update(readFileSync(path.join(out,n))).digest('hex');
const identities = JSON.parse(execFileSync(process.execPath, ['--import','tsx','--input-type=module','-e',
  'import { buildIdentities } from "./server/build-identities.ts"; process.stdout.write(JSON.stringify(buildIdentities(...JSON.parse(process.env.QSB_BUILD_IDENTITIES_INPUT))));'
], {encoding:'utf8', env:{...process.env,QSB_BUILD_IDENTITIES_INPUT:JSON.stringify([solverId])}}));
const after=execFileSync('git',['status','--porcelain'],{encoding:'utf8'}).trim();
// Dependency preparation must not silently modify tracked source.
if(clean && after) throw Error('Build changed tracked source; review and rebuild from a clean commit');
writeFileSync(path.join(out,'manifest.json'),JSON.stringify({commit,clean,network,mainnetEnabledDefault:false,identities,files,frontend_files:frontendFiles},null,2)+'\n');
console.log(`Prepared ${network} artifacts for ${commit}; clean=${clean}. No cloud changes.`);
