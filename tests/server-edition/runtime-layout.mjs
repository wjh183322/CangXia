// Offline audit for the repository's explicit Docker allowlist. Fail on an
// unfamiliar rule instead of silently assuming an image input was copied.
import assert from 'node:assert/strict';
import path from 'node:path';

const safe=p=>p && !p.includes('\\') && !p.includes(':') && !p.startsWith('/') &&
  p!=='.' && !p.split('/').includes('..') && path.posix.normalize(p)===p;
export function dockerLayout(dockerfile,ignore,inputs){
  const rules=ignore.split(/\r?\n/).map(s=>s.trim()).filter(s=>s&&!s.startsWith('#'));
  assert.equal(rules.shift(),'**','Docker context must default to exclusion');
  const allowed=new Set();
  for(const rule of rules){
    const file=rule.slice(1);
    assert.ok(rule.startsWith('!') && safe(file) && inputs.has(file),'unexpected context rule '+rule);
    assert.ok(!allowed.has(file),'duplicate context input '+file);
    allowed.add(file);
  }
  const copies=new Map(),targets=new Set(),mounts=new Set();
  let rooted=false;
  for(const raw of dockerfile.split(/\r?\n/)){
    const line=raw.trim();
    if(!line||line.startsWith('#'))continue;
    if(/^WORKDIR\b/i.test(line)){
      assert.ok(!rooted&&line==='WORKDIR /opt/cangxia','unreviewed WORKDIR '+line);
      rooted=true;
      continue;
    }
    if(/^FROM\b/i.test(line))assert.ok(!rooted,'unexpected stage after WORKDIR');
    if(/(?:^|\s)--mount\b/.test(line)){
      const bind=/^RUN --mount=type=bind,source=([^,\s]+),target=([^,\s]+)(?:\s|$)/.exec(line);
      assert.ok(rooted&&bind&&line.indexOf('--mount')===line.lastIndexOf('--mount'),'unreviewed build mount '+line);
      const [,source,target]=bind;
      assert.ok(allowed.has(source)&&target==='/opt/cangxia/'+source&&!mounts.has(source),'unexpected build mount '+line);
      mounts.add(source);
      continue;
    }
    if(!/^(?:COPY|ADD)\b/i.test(line))continue;
    if(line==='COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node')continue;
    assert.ok(rooted&&!line.includes('$'),'unexpected COPY outside fixed WORKDIR '+line);
    const match=/^COPY (\S+) (\S+)$/.exec(line);
    assert.ok(match && safe(match[1]),'unreviewed COPY syntax '+line);
    const [,source,out]=match;
    const directory=source.endsWith('/');
    const dest=out.replace(/^\/opt\/cangxia\//,'').replace(/^\.\//,'');
    assert.ok(dest==='.'||safe(dest),'unexpected target '+out);
    const files=[...allowed].filter(p=>directory?p.startsWith(source):path.matchesGlob(p,source));
    assert.ok(files.length,'empty COPY '+source);
    for(const p of files){
      const name=directory?p.slice(source.length):path.posix.basename(p);
      const target=dest==='.'?name:dest.endsWith('/')?dest+name:dest;
      // The package manifests are copied once for npm ci and again with the source tree.
      if(copies.get(p)===target)continue;
      assert.ok(safe(target)&&!targets.has(target)&&!copies.has(p),'ambiguous COPY '+p);
      copies.set(p,target);
      targets.add(target);
    }
  }
  assert.ok(rooted,'missing WORKDIR');
  for(const p of mounts)assert.ok(!copies.has(p)&&!targets.has(p),'COPY conflicts with build mount '+p);
  assert.deepEqual([...allowed].filter(p=>!copies.has(p)&&!mounts.has(p)),[],'unused context inputs');
  return {allowed,copies,targets,mounts};
}

// These paths are eligible ONLY for omission from a disposable test bundle.
// Keep the actual manifests, exports, test callers and old readers untouched.
export const trialFiles=Object.freeze(['electron/verification-view.mjs','electron/download-selection.mjs']);
const splitScope=new Map([
  ['electron/main.mjs','开窗与 IPC 分开，保留进程隔离'],
  ['electron/server-client.mjs','传输与使用权分开，保留原操作回执'],
  ['src/main.jsx','按页面状态拆分，保留原窗口与单包'],
  ['src/defect-repair-ui.jsx','检查列表与修复确认分开'],
  ['server/read-jobs.mjs','调度与证据写入分开，保持事务顺序'],
  ['server/files.mjs','目录核对与文件登记分开，保留原件证明'],
  ['server/downloads.mjs','调度与传输分开，保留任务实例和顺序'],
  ['server/maintenance.mjs','问题查询与补齐授权分开'],
  ['server/catalogue.mjs','只读投影与选择核对分开'],
  ['server/session.mjs','命令分发与使用权核对分开'],
  ['server/source-provider.mjs','来源请求与响应解析分开'],
  ['server/removal.mjs','预览与实际移除分开，保留恢复证据'],
  ['server/media.mjs','资源选择与分段传输分开，逐段核权']
]);

export function disposition(file,flags){
  if(trialFiles.includes(file)){
    assert.ok(flags==='—'||flags==='T','trial input gained a consumer: '+file);
    return ['候选移除',file.endsWith('/verification-view.mjs')?'仅试排除旧验证窗口副本':'仅试排除旧下载选择副本'];
  }
  if(flags==='—')return ['需确认','未找到调用证据，先保留'];
  if(splitScope.has(file))return ['仅拆分',splitScope.get(file)];
  if(/^[TS]+$/.test(flags))return ['需确认','独立旧端、测试或脚本仍需核对'];
  if(flags.includes('L'))return ['保留','旧备份服务仍可到达'];
  if(flags.includes('D'))return ['保留','独立诊断仍可到达'];
  if(file.endsWith('.sql'))return ['保留','建库与旧结构升级'];
  if(flags.includes('C')&&!flags.includes('N'))return ['保留','维护命令仍可到达'];
  return ['保留','运行或构建入口仍可到达'];
}
