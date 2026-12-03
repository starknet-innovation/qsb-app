#!/usr/bin/env node
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, cpSync, readFileSync, writeFileSync, readdirSync, chmodSync } from 'node:fs';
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
// The runtime image's build context: one bundle that serves QSB_SERVICE (server/cloud-run.ts), the
// offline consensus adapter the API runs, and server/Dockerfile. Each service loads only its own modules.
const image = path.join(out,'image');
mkdirSync(image);
await build({stdin:{contents:'import { main } from "./server/cloud-run.ts";\nmain().catch((error) => { console.error(error); process.exit(1); });\n',resolveDir:root,sourcefile:'cloud-run-main.ts',loader:'ts'},outfile:path.join(image,'server.cjs'),bundle:true,platform:'node',target:'node22',format:'cjs',minify:true,define:{'import.meta.env':'undefined'},logLevel:'warning'});
cpSync('server/Dockerfile',path.join(image,'Dockerfile'));
execFileSync('node',[path.join(root,'consensus/build.mjs'),path.join(image,'native')],{stdio:'inherit'});
execFileSync('node',[path.join(root,'consensus/test-linux.mjs'),path.join(image,'native')],{stdio:'inherit'});
const walk=(dir,prefix='')=>readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(dir,e.name),prefix+e.name+'/'):[prefix+e.name]);
// Fixed modes, so the image doesn't depend on the builder's umask: only the adapter is executable.
for (const n of walk(image)) chmodSync(path.join(image,n), n==='native/qsb-consensus'?0o755:0o644);
const frontendFiles=walk(path.join(out,'frontend')).sort();
const imageFiles=walk(image).sort();
// The build records the same generated grinder release the application serves.
const files={};
for(const n of [...imageFiles.map(n=>'image/'+n),...frontendFiles.map(n=>'frontend/'+n)]) files[n]=createHash('sha256').update(readFileSync(path.join(out,n))).digest('hex');
// One digest of the whole context: each file's path and hash, in order.
const contextSha256=createHash('sha256').update(imageFiles.map(n=>`${files['image/'+n]}  ${n}\n`).join('')).digest('hex');
const identities = JSON.parse(execFileSync(process.execPath, ['--import','tsx','--input-type=module','-e',
  'import { buildIdentities } from "./server/build-identities.ts"; import { grinderRelease } from "./src/lib/releases/registry.generated.ts"; process.stdout.write(JSON.stringify(buildIdentities(grinderRelease.id)));'
], {encoding:'utf8'}));
const after=execFileSync('git',['status','--porcelain'],{encoding:'utf8'}).trim();
// Dependency preparation must not silently modify tracked source.
if(clean && after) throw Error('Build changed tracked source; review and rebuild from a clean commit');
writeFileSync(path.join(out,'manifest.json'),JSON.stringify({commit,clean,network,mainnetEnabledDefault:false,identities,image:{context:'image',dockerfile:'image/Dockerfile',platform:'linux/amd64',files:imageFiles.map(n=>'image/'+n),context_sha256:contextSha256},files,frontend_files:frontendFiles},null,2)+'\n');
console.log(`Prepared ${network} artifacts for ${commit}; clean=${clean}. Build the image with: docker build --platform linux/amd64 ${path.relative(root,image)}. No cloud changes.`);
