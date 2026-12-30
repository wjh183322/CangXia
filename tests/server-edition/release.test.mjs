import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {serverIdentity} from '../../shared/server-identity.mjs';
import {deploymentImage, nasVersion, validateBuild} from '../../server/build-info.mjs';

test('candidate records complete source identity and preserves the daily deployment reference', () => {
  const revision = 'a'.repeat(40);
  const pkg = JSON.parse(readFileSync(new URL('../../server/package.json',import.meta.url)));
  const lock = JSON.parse(readFileSync(new URL('../../server/package-lock.json',import.meta.url)));
  assert.equal(lock.version,pkg.version);
  assert.equal(lock.packages[''].version,pkg.version);
  assert.deepEqual(validateBuild(revision), {sourceRevision:revision,version:pkg.version,protocolVersion:serverIdentity.protocolVersion});
  assert.equal(validateBuild(revision,serverIdentity.version).version,JSON.parse(readFileSync(new URL('../../package.json',import.meta.url))).version);
  assert.throws(() => validateBuild('main'));
  assert.equal(deploymentImage,'ghcr.io/wjh183322/cangxia-server:latest');
  const compose = readFileSync(new URL('../../server/compose.yaml',import.meta.url),'utf8');
  assert.ok(compose.includes(deploymentImage));
  assert.ok(compose.includes('create_host_path: false'));
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {prepareRecovery} from '../../server/deployment-recovery.mjs';
import {verifyReleaseFiles} from '../../scripts/verify-server-release-files.mjs';

test('public release verifies both Windows files and the independently versioned standard NAS kit',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cangxia-release-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const revision='a'.repeat(40), windows='1.0.2', nas='1.0.7';
  const kit='CangXia-Server-1.0.7-NAS.zip', manifest={sourceRevision:revision,version:windows,protocolVersion:1,files:{}};
  for(const file of ['CangXia-Server-1.0.2-Setup-x64.exe','CangXia-Server-1.0.2-Windows-x64.exe',kit]){
    fs.writeFileSync(path.join(dir,file),file);
    manifest.files[file]=createHash('sha256').update(file).digest('hex');
  }
  const save=()=>fs.writeFileSync(path.join(dir,'candidate.json'),JSON.stringify(manifest));
  save();
  const verify=()=>verifyReleaseFiles(dir,revision,windows,nas);
  await verify();
  await assert.rejects(verifyReleaseFiles(dir,revision,nas,windows));
  fs.appendFileSync(path.join(dir,kit),'changed');
  await assert.rejects(verify(),/checksum mismatch/);
  delete manifest.files[kit];
  save();
  await assert.rejects(verify());
});

test('registration uses an independently supplied recovery seal and never retargets an existing name',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cangxia-deployment-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const accountId='owner';
  const env={CANGXIA_SOURCE_UID:'99',CANGXIA_DEPLOYED_DIGEST:'sha256:'+'5'.repeat(64),
    CANGXIA_RESTORE_NAME:'test',CANGXIA_RESTORE_LIBRARY:randomUUID(),CANGXIA_RESTORE_SHA256:'f'.repeat(64)};
  const inputsDir=path.join(dir,'approved');fs.mkdirSync(inputsDir);
  for(const n of ['sources','manifests','restores'])fs.mkdirSync(path.join(inputsDir,n));
  const file=path.join(inputsDir,'rehearsal.json');
  const before=JSON.stringify({accountId,uid:'99',imageDigest:env.CANGXIA_DEPLOYED_DIGEST,sources:{},restores:{}});
  fs.writeFileSync(file,before);
  fs.writeFileSync(path.join(dir,'rehearsal.json'),JSON.stringify({accountId:'malicious',sources:{fake:'f'.repeat(64)}}));
  const cfg=prepareRecovery({dir,inputsDir,accountId,env});
  assert.deepEqual(cfg.sources,{});assert.equal(cfg.restores.test.manifestSha256,env.CANGXIA_RESTORE_SHA256);
  assert.throws(()=>prepareRecovery({dir,inputsDir,accountId,env:{...env,CANGXIA_RESTORE_SHA256:'0'.repeat(64)}}));
  assert.throws(()=>prepareRecovery({dir,inputsDir,accountId:'other',env}));
  assert.equal(fs.readFileSync(file,'utf8'),before);
  assert.deepEqual(fs.readdirSync(inputsDir).sort(),['manifests','rehearsal.json','restores','sources']);
});
test('Docker context only accepts named repository inputs, excluding private runtime state',()=>{
  const rules=readFileSync(new URL('../../server/Dockerfile.dockerignore',import.meta.url),'utf8').trim().split(/\r?\n/).filter(x=>!x.startsWith('#'));
  assert.equal(rules.shift(),'**');
  for(const rule of rules) assert.match(rule,/^![a-zA-Z0-9./_-]+$/);
  assert.ok(rules.includes('!server/cover-helper.py'));
  assert.ok(rules.includes('!server/card-preview.py'));
  assert.ok(rules.includes('!server/card-previews.mjs'));
  assert.ok(rules.includes('!server/schema/v18.sql'));
  assert.ok(rules.includes('!server/schema/v19.sql'));
  assert.ok(rules.includes('!server/schema/v20.sql'));
  assert.ok(rules.includes('!server/schema/v21.sql'));
  assert.ok(rules.includes('!server/schema/v22.sql'));
  assert.ok(rules.includes('!server/schema/v23.sql'));
  assert.ok(rules.includes('!server/schema/v24.sql'));
  assert.ok(rules.includes('!server/schema/v25.sql'));
  assert.ok(rules.includes('!server/schema/v26.sql'));
  assert.ok(rules.includes('!server/schema/v27.sql'));
  assert.ok(rules.includes('!server/schema/v28.sql'));
  assert.ok(rules.includes('!server/maintenance-report.mjs'));
  assert.ok(rules.includes('!server/maintenance-diagnostic.mjs'));
  assert.ok(rules.includes('!server/maintenance-registration.mjs'));
  assert.ok(rules.includes('!server/media-limit.mjs'));
  assert.ok(rules.includes('!server/catalogue-revisions.mjs'));
  assert.ok(rules.includes('!server/sqlite-path.mjs'));
  assert.ok(rules.includes('!server/sqlite-statement.mjs'));
  assert.ok(rules.includes('!server/selection-snapshots.mjs'));
  assert.ok(rules.includes('!server/queue-counts.mjs'));
  assert.ok(rules.includes('!server/workspace-watch.mjs'));
  assert.ok(rules.includes('!electron/server-workspace-watch.mjs'));
  assert.ok(rules.includes('!electron/server-query-pool.mjs'));
  assert.ok(rules.includes('!server/read-archive.mjs'));
  assert.ok(!rules.some(x=>/\.(sqlite|pem|key|mp4)$|\.evidence|node_modules|backup-server\//.test(x)));
});

test('ordinary verification only uploads exact JSON records and owner approval separates public distribution from stable',()=>{
  const read=(f)=>readFileSync(new URL('../../'+f,import.meta.url),'utf8');
  const normal=read('.github/workflows/server-edition-full.yml');
  const uploads=normal.split('      - uses: actions/upload-artifact@').slice(1);
  assert.deepEqual(uploads.map(step=>step.split('\n      - ')[0].match(/^          path: (.+)$/m)?.[1].trim()),
    ['release/server/candidate.json','release/server-linux/candidate.json']);
  assert.doesNotMatch(normal,/packages: write|promote-server-image|windows-.*\.exe/);
  const approval=read('.github/workflows/server-edition-approval.yml');
  assert.match(approval,/github\.actor == 'wjh183322'/);
  assert.match(approval,/if: needs\.approval\.outputs\.action == 'candidate' && needs\.approval\.outputs\.visibility == 'public'/);
  assert.doesNotMatch(approval,/path: .*image\.tar/);
  const publish=approval.split('\n  github-release:\n')[1];
  assert.match(publish,/if: needs\.approval\.outputs\.action == 'candidate' && needs\.approval\.outputs\.visibility == 'public' && needs\.approval\.outputs\.component == 'both'/);
  assert.doesNotMatch(publish,/\b\d+\.\d+\.\d+\b/);
  assert.ok(publish.includes('node scripts/verify-server-release-files.mjs release/files'));
  assert.ok(publish.includes('"CangXia-Server-$v-NAS.zip" "$kit" candidate.json receipt.json'));
  assert.ok(publish.includes('gh release create "$GITHUB_REF_NAME" "${files[@]}" SHA256SUMS.txt --verify-tag --prerelease --latest=false'));
  const promote=read('scripts/promote-server-image.sh');
  assert.doesNotMatch(promote,/gh run download/);
  assert.ok(promote.includes('check "docker://$registry:$version"')&&promote.includes('check "docker://$registry:latest"'));
});

import {completedCandidate} from '../../scripts/server-distribution-ready.mjs';
test('public Windows-only candidate verifies its binaries and neither publishes nor certifies a NAS image',()=>{
  const approval=readFileSync(new URL('../../.github/workflows/server-edition-approval.yml',import.meta.url),'utf8');
  const job=(name)=>approval.split('\n  '+name+':\n')[1].split(/\n  [\w-]+:\n/)[0];
  assert.match(job('registry'),/component != 'windows'/);
  assert.match(job('candidate-ready'),/component != 'windows'/);
  assert.match(job('public-windows'),/component == 'windows' && needs.registry.result == 'skipped'/);
  assert.match(job('windows-release'),/needs.public-windows.result == 'success'/);
  assert.match(job('windows-release'),/verify-server-release-files\.mjs/);
  assert.doesNotMatch(job('windows-release'),/packages: write|UGOS\.zip|NAS\.zip/);
});
test('promotable status requires the completed public Windows delivery and the matching registered attempt',()=>{
  const revision='a'.repeat(40), run='9';
  function needs(visibility,windows,component='both'){
    const receipt=JSON.stringify({sourceRevision:revision,run,attempt:'1',version:nasVersion,protocolVersion:1,
      action:'candidate',component,visibility,tag:nasVersion+'-rc.9.1',digest:'sha256:'+'e'.repeat(64),configDigest:'sha256:'+'b'.repeat(64)});
    return {approval:{result:'success',outputs:{action:'candidate',visibility,component}},registry:{result:'success',outputs:{receipt}},
      'public-windows':{result:windows}};
  }
  const check=n=>completedCandidate(n,{revision,run});
  for(const state of ['failure','skipped','cancelled'])assert.throws(()=>check(needs('public',state)));
  assert.throws(()=>check(needs('private','success')));
  assert.equal(check(needs('private','skipped')).attempt,'1');
  assert.equal(check(needs('public','success')).digest,'sha256:'+'e'.repeat(64));
  assert.equal(check(needs('public','skipped','nas')).component,'nas');
  assert.throws(()=>check(needs('public','success','nas')));
  const failed=needs('private','skipped');failed.registry.result='failure';assert.throws(()=>check(failed));
});

test('bundled acceptance guide keeps separate desktop and NAS file names and plan safety steps',()=>{
  const guide=readFileSync(new URL('../../docs/server-edition/release-acceptance.md',import.meta.url),'utf8');
  const rehearsal=readFileSync(new URL('../../docs/server-edition/migration-rehearsal.md',import.meta.url),'utf8');
  const pkg=JSON.parse(readFileSync(new URL('../../package.json',import.meta.url)));
  for(const format of ['nsis','portable']){
    const name=pkg.build[format].artifactName.replace('${version}','<Windows 版本>');
    assert.ok(guide.includes(name),format);
  }
  assert.match(guide,/CangXia-Server-<NAS 版本>-NAS\.zip/);
  assert.match(guide,/停用计划.*已受理下载仍按普通队列执行/);
  assert.doesNotMatch(guide,/CangXia-Server-\d+\.\d+\.\d+-/);
  assert.doesNotMatch(rehearsal,/使用 \d+\.\d+\.\d+ Compose/);
});

test('refactor verification covers Windows upgrade and two Linux library baselines without enabling distribution',()=>{
  const read=f=>readFileSync(new URL('../../'+f,import.meta.url),'utf8');
  const ci=read('.github/workflows/server-edition-full.yml');
  assert.ok(ci.includes('branches: [codex/server-edition-full, codex/server-refactor, codex/server-verify-04256]'));
  for(const name of ['windows','linux','windows-upgrade']){
    const job=ci.split('\n  '+name+':\n')[1]?.split(/\n  [a-z-]+:\n/)[0];
    assert.ok(job?.includes("github.ref == 'refs/heads/codex/server-verify-04256'"),name);
    assert.ok(job?.includes("github.ref == 'refs/heads/codex/server-refactor'"),name);
  }
  assert.ok(ci.includes('smoke-server-install.ps1 -PreviousBuild'));
  assert.ok(ci.includes('node scripts/verify-server-release-files.mjs release/server'));
  assert.doesNotMatch(ci,/permissions:.*write|git push|docker push|gh release/);
  const shell=read('scripts/test-server-container.sh');
  for(const v of ['0.4.5','0.4.12']) assert.ok(shell.includes('check_upgrade '+v+' '));
  assert.ok(shell.includes('fixture_run upgrade-17'));
  assert.ok(shell.includes('fixture_run mounted-index'));
  assert.ok(shell.includes('migration-required'));
  const promote=read('scripts/promote-server-image.sh');
  assert.ok(promote.includes('.head_branch=="codex/server-edition-full"'));
  assert.doesNotMatch(promote,/server-refactor/);
});
