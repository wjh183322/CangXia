import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyBackfill } from '../../server/backfill-preview.mjs';
import { detailSourceState, filteredSourceState } from '../../shared/source-state.mjs';

const at = '2026-04-01T00:00:00Z';
const verified = (state) => ({
  state,
  method: 'platform',
  checkedAt: at,
  reason: state === 'available' ? '平台返回对应作品详情和媒体资源' : '平台返回明确的作品删除标记'
});
const asset = (key, kind = 'image', hash = 'a') => ({
  key,
  kind,
  size: 100,
  sha256: hash.repeat(64),
  status: 'verified'
});
function work(overrides = {}) {
  return {
    id: '2',
    old: { name: '作品', type: 'video', sourceStatus: verified('available') },
    current: null,
    oldMemberships: [{ sourceId: 'total', position: 1 }],
    currentMemberships: [],
    archiveVerified: true,
    requiredKeys: [],
    assets: [],
    currentAssets: [],
    mediaIssues: [],
    currentMediaIssues: [],
    history: [],
    currentHistory: [],
    oldTags: [],
    currentTags: [],
    currentTagsVersion: 0,
    deletions: [],
    ...overrides
  };
}
function source(visibleOrder = ['4', '1', '3'], extra = {}) {
  return {
    id: 'total',
    name: '总收藏',
    oldOrder: ['1', '2', '3'],
    observedOrder: ['4', '1', '3'],
    visibleOrder,
    coverage: { status: 'complete', runId: 'read-1', started: at, reason: 'complete', attempts: [] },
    ...extra
  };
}
function preview(w = work(), sources = [source()], extra = {}) {
  return classifyBackfill({
    uid: '42',
    libraryId: 'test',
    seal: '0'.repeat(64),
    identity: { source: 'windows#1', sourceId: 'legacy-test' },
    works: Array.isArray(w) ? w : [w],
    sources,
    historySummaries: [],
    ...extra
  });
}
const row = (...args) => preview(...args).rows[0];

test('independent image counts must agree even when the shorter declared sequence is complete', () => {
  const keys = Array.from({ length: 8 }, (_, i) => 'image-' + i);
  for (const [declared, images, required] of [
    [5, 8, 8],
    [5, 0, 8],
    [5, 8, 0],
    [undefined, 8, 5]
  ]) {
    const old = {
      type: 'images',
      mediaQuality: { identities: { imageCount: declared } },
      images: keys.slice(0, images).map((_, index) => ({ index }))
    };
    const r = row(
      work({ old, requiredKeys: keys.slice(0, required), assets: keys.slice(0, 5).map((k) => asset(k)) })
    );
    assert.equal(r.category, 'pending');
    assert.equal(r.media.complete, false);
    assert.deepEqual(r.media.missingNumbers, [6, 7, 8]);
    assert.match(r.media.reason, /张数|序号/);
  }
});
test('old and current original counts and media types govern the same preview', () => {
  const album = (n) => ({ type: 'images', images: Array.from({ length: n }, (_, index) => ({ index })) });
  const files = album(8).images.map(({ index }) => asset('image-' + index));
  for (const [old, current] of [[album(5), album(8)], [album(8), album(5)]]) {
    const r = row(work({ old, current, assets: files.slice(0, 5), oldTags: ['补充'] }));
    assert.deepEqual(r.media.missingNumbers, [6, 7, 8]);
    assert.equal(r.media.complete, false);
    assert.equal(r.category, 'pending');
    assert.equal(r.tags.category, 'pending');
  }
  for (const [old, current] of [[album(8), { type: 'video' }], [{ type: 'video' }, album(8)]]) {
    const r = row(work({ old, current, assets: [...files, asset('video', 'video')] }));
    assert.equal(r.media.complete, false);
    assert.equal(r.category, 'pending');
    assert.match(r.media.reason, /类型/);
  }
  const r = row(work({
    old: { type: 'images' }, current: album(8),
    assets: [{ ...files[7], status: 'missing' }], currentAssets: files, oldTags: ['补充']
  }));
  assert.equal(r.media.complete, true);
  assert.deepEqual(r.media.missingNumbers, []);
  assert.equal(r.media.files.find((f) => f.key === 'image-7').category, 'existing');
  assert.equal(r.tags.category, 'eligible');
});
test('unavailability requires an affirmative result from a known work-level producer', () => {
  for (const reason of [
    '平台未提供删除标记',
    '并非作品已删除',
    '无法排除原作品不可访问',
    '平台返回明确的作品删除标记（模拟提示）',
    '后台维护中，无法观看'
  ]) {
    const r = row(work({ old: { type: 'video', sourceStatus: { ...verified('unavailable'), reason } } }));
    assert.equal(r.category, 'pending', reason);
    assert.equal(r.sourceState.state, 'unknown', reason);
  }
  const detail = detailSourceState({ aweme_id: '2', is_delete: 1 }, '2');
  const filtered = filteredSourceState(
    {
      status_code: 0,
      aweme_detail: null,
      filter_detail: { aweme_id: '2', filter_reason: 'status_audit_self_see' }
    },
    '2'
  );
  for (const verdict of [detail, filtered]) {
    assert.equal(
      row(work({ old: { type: 'video', sourceStatus: { ...verdict, method: 'platform', checkedAt: at } } }))
        .category,
      'skipped'
    );
    assert.equal(
      row(work({ old: { type: 'video', sourceStatus: { ...verdict, method: 'unknown', checkedAt: at } } }))
        .category,
      'pending'
    );
  }
});
test('report projections withhold credential aliases and private keys in free text and legacy identifiers', () => {
  for (const leak of [
    'session.id:LEAK',
    'access.key.id=LEAK',
    '凭据：LEAK',
    '-----BEGIN OPENSSH PRIVATE KEY-----\nLEAK\n-----END OPENSSH PRIVATE KEY-----'
  ]) {
    const r = preview(
      work({ old: { type: 'video', name: leak }, oldTags: [leak], mediaIssues: [leak] }),
      [source(undefined, { name: leak })],
      { historySummaries: [{ sourceId: 'total', runId: leak, started: at, summary: {} }] }
    );
    assert.doesNotMatch(JSON.stringify(r), /LEAK/);
  }
});
test('global protections cannot bring an unrelated author, unrequested folder or orphan into a collection report', () => {
  const receipt = { scope: 'files', origin: 'old', reason: '已移除文件' };
  for (const oldMemberships of [
    [],
    [{ sourceId: 'author:7', position: 0 }],
    [{ sourceId: 'folder:8', position: 0 }]
  ]) {
    const w = work({ oldMemberships, currentMemberships: ['author:9'], deletions: [receipt] });
    assert.equal(preview(w).rows.length, 0);
    assert.equal(preview({ ...w, currentMemberships: ['total'] }).rows.length, 1);
    assert.equal(
      preview({
        ...w,
        deletions: [receipt, { scope: 'membership', sourceId: 'total', origin: 'old', reason: '移除归属' }]
      }).rows.length,
      1
    );
  }
});

test('consecutive missing works share a two-sided gap in old order; other sources are independent', () => {
  const oldOrder = ['1', '2', '5', '3'];
  const sources = [source(undefined, { oldOrder }), source(['1', '6', '3'], { id: 'folder:9', oldOrder })];
  const items = ['2', '5'].map((id, i) =>
    work({ id, oldMemberships: sources.map((s) => ({ sourceId: s.id, position: i + 1 })) })
  );
  const report = preview(items, sources);
  assert.equal(report.summary.counts.works.eligible, 2);
  assert.equal(report.summary.counts.memberships.pending, 2);
  assert.deepEqual(
    report.sourceOrders.filter((s) => s.sourceId === 'total').map((o) => o.workId),
    ['4', '1', '3']
  );
  for (const [i, w] of report.rows.entries()) {
    const [a, b] = w.memberships;
    assert.equal(w.id, 'work:' + items[i].id);
    assert.equal(w.category, 'eligible');
    assert.deepEqual(a.proposedPosition, { after: '1', before: '3', oldPosition: i + 1 });
    assert.equal(b.category, 'pending');
    assert.equal(b.currentAfterLeft, '6');
    assert.equal(b.proposedPosition, null);
    assert.ok(b.reason.length > 0);
  }
});
test('visible/observed gaps, reversed order, single/no anchors, unknown rank and incomplete reads need review', () => {
  for (const s of [
    source(['1', '7', '3']),
    source(['1', '3'], { observedOrder: ['1', '7', '3'] }),
    source(['3', '1']),
    source(['1', '3'], { observedOrder: ['3', '1'] }),
    source(['1']),
    source(['9']),
    source(undefined, { oldOrder: ['1', '3'] }),
    source(undefined, { coverage: { status: 'insufficient', reason: 'sample', attempts: [] } })
  ]) {
    const r = row(work(), [s]);
    assert.equal(r.category, 'pending');
    assert.equal(r.memberships[0].proposedPosition, null);
    assert.ok(r.reasons.length);
  }
});
test('5/8 originals list exact human-facing ordinals and hold even a settled source gap', () => {
  const w = work({
    old: { type: 'images', images: Array.from({ length: 8 }, (_, index) => ({ index })) },
    assets: [0, 1, 3, 5, 7].map((i) => asset('image-' + i))
  });
  const r = row(w);
  assert.equal(r.category, 'pending');
  assert.deepEqual(r.media.availableNumbers, [1, 2, 4, 6, 8]);
  assert.deepEqual(r.media.missingNumbers, [3, 5, 7]);
  assert.equal(r.memberships[0].category, 'pending');
  assert.equal(
    r.media.files.some((f) => f.category === 'eligible'),
    false
  );
});
test('proven unavailability, verified archive and actual resource types govern whole-work status', () => {
  const old = { type: 'video', sourceStatus: verified('unavailable') };
  assert.equal(row(work({ old, assets: [asset('video', 'video')] })).category, 'eligible');
  assert.equal(row(work({ old, assets: [asset('metadata', 'metadata')] })).category, 'skipped');
  for (const a of [asset('cover'), asset('thumbnail'), asset('audio', 'audio')])
    assert.equal(row(work({ old, assets: [a] })).category, 'pending');
  for (const mods of [
    { archiveVerified: false },
    { mediaIssues: ['加密方式无法核实'] },
    { assets: [{ ...asset('video', 'video'), status: 'invalid' }] },
    { old: { type: 'video', remoteState: 'unavailable' } },
    { old: { type: 'video', sourceStatus: { ...verified('unavailable'), reason: '登录失效，请重试' } } },
    { old: { type: 'images' }, assets: [asset('image-0')] },
    { old: { type: 'video' } },
    {
      old: {
        ...old,
        sourceAttempt: {
          state: 'unknown',
          reason: '访问失败',
          method: 'platform',
          checkedAt: '2026-05-01T00:00:00Z'
        }
      }
    }
  ])
    assert.equal(row(work({ old, ...mods })).category, 'pending');
  assert.equal(
    row(work({ requiredKeys: ['video'], assets: [{ ...asset('video', 'video'), status: 'missing' }] }))
      .category,
    'pending'
  );
});
test('existing work exposes per-asset hashes, old facts, membership differences and deliberate tag edits', () => {
  const h = {
    runId: 'past-1',
    sourceId: 'total',
    started: at,
    foundAt: at,
    batchId: 'batch-1',
    workId: '2',
    kind: 'fill',
    position: 9
  };
  const a = asset('video', 'video'),
    b = asset('cover');
  const w = work({
    current: { title: '新标题' },
    currentMemberships: ['total'],
    assets: [a, b, b],
    currentAssets: [a],
    history: [h],
    oldTags: ['旧标签'],
    currentTagsVersion: 2
  });
  const r = row(w);
  assert.equal(r.category, 'eligible');
  assert.equal(r.title, '新标题');
  assert.equal(r.media.files.length, 2);
  assert.equal(r.media.files.find((f) => f.key === 'video').category, 'existing');
  assert.equal(r.media.files.find((f) => f.key === 'cover').category, 'eligible');
  assert.equal(r.history[0].foundAt, at);
  assert.equal(r.history[0].category, 'eligible');
  assert.equal(r.tags.preserveCurrent, true);
  const conflict = row({ ...w, currentAssets: [asset('video', 'video', 'b')] });
  assert.equal(conflict.category, 'pending');
  assert.equal(conflict.media.files.find((f) => f.key === 'video').category, 'pending');
  assert.equal(row({ ...w, assets: [a], oldTags: [], currentHistory: [h] }).category, 'existing');
  assert.equal(
    row({ ...w, assets: [a], oldTags: [], currentHistory: [{ ...h, foundAt: '2026-05-01T00:00:00Z' }] })
      .category,
    'pending'
  );
});
test('scope of an explicit removal protects the affected difference; a global removal prevents all suggestions', () => {
  const sources = [source(), source(undefined, { id: 'folder:9' })];
  const w = work({
    oldMemberships: sources.map((s) => ({ sourceId: s.id, position: 1 })),
    deletions: [{ scope: 'membership', sourceId: 'folder:9', origin: 'current', reason: '服务库移除归属' }]
  });
  const r = row(w, sources);
  assert.equal(r.category, 'eligible');
  assert.deepEqual(
    r.memberships.map((m) => m.category),
    ['eligible', 'skipped']
  );
  const deleted = row(
    { ...w, deletions: [{ scope: 'work', origin: 'old', reason: '旧库删除回执' }] },
    sources
  );
  assert.equal(deleted.category, 'skipped');
  assert.ok(deleted.memberships.every((m) => m.category === 'skipped'));
  const files = row(
    work({
      assets: [asset('video', 'video')],
      deletions: [{ scope: 'files', origin: 'current', reason: '主动移除文件' }]
    })
  );
  assert.equal(files.media.files[0].category, 'skipped');
});
test('public projection drops raw source data, signed URLs, local paths and out-of-scope author-only works', () => {
  const leak = 'https://private.invalid/?sessionid=secret';
  const w = work({
    old: {
      name: '作品',
      type: 'video',
      author: { nickname: '作者', avatar: leak },
      url: leak,
      sourceStatus: verified('available'),
      coAuthors: [{ nickname: '共创', avatar: leak }],
      tags: ['话题']
    },
    currentTags: [leak],
    mediaIssues: ['错误 C:\\private\\secret'],
    oldMemberships: [
      { sourceId: 'total', position: 1 },
      { sourceId: 'author:secret', position: 1 }
    ]
  });
  const summaries = [{ sourceId: 'total', runId: null, started: at, summary: { count: 8, message: leak } }];
  const r = preview(
    [w, work({ id: '8', oldMemberships: [{ sourceId: 'author:secret', position: 0 }] })],
    undefined,
    { historySummaries: summaries }
  );
  assert.deepEqual(
    r.rows.map((w) => w.workId),
    ['2']
  );
  assert.equal(r.historySummaries[0].count, 8);
  assert.equal(r.summary.historyCoverage.itemCount, 0);
  assert.equal(r.rows[0].history.length, 0);
  assert.doesNotMatch(JSON.stringify(r), /private|sessionid|author:secret/);
});
test('absence alone cannot confirm unavailability; stale orphaned media and histories must not revive a deleted record', () => {
  const old = { type: 'video', sourceStatus: { ...verified('unavailable'), reason: '本轮完整读取未再返回' } };
  assert.equal(row(work({ old })).category, 'pending');
  const past = { runId: 'past', workId: '2', sourceId: 'total', started: at, kind: 'fill', position: 1 };
  const r = row(
    work({
      old: { type: 'video', sourceStatus: verified('unavailable') },
      current: { type: 'video' },
      history: [past]
    })
  );
  assert.equal(r.category, 'skipped');
  assert.equal(r.history[0].category, 'skipped');
  const receipt = row(
    work({
      old: null,
      oldMemberships: [],
      deletions: [{ scope: 'membership', sourceId: 'total', origin: 'old', reason: '来源已删除' }]
    })
  );
  assert.equal(receipt.category, 'skipped');
});
test('an original link cannot supply media proof, protected files never make new offline works eligible', () => {
  const w = work({
    old: { type: 'video', url: 'https://www.douyin.com/video/2', sourceStatus: verified('unavailable') },
    assets: [asset('video', 'video')],
    deletions: [{ scope: 'asset', key: 'video', origin: 'current', reason: '手工移除该文件' }]
  });
  const r = row(w);
  assert.equal(r.category, 'pending');
  assert.equal(r.media.files[0].category, 'skipped');
  assert.equal(r.memberships[0].category, 'pending');
});
test('ten thousand old positions use indexed neighbours without scanning each source for each work', () => {
  const ids = Array.from({ length: 10000 }, (_, i) => String(1000 + i)),
    visible = ids.filter((_, i) => i % 2 === 0);
  for (const a of [ids, visible]) {
    a.indexOf = a.findIndex = () => {
      throw Error('per-row search on source order');
    };
  }
  const rows = ids.flatMap((id, i) =>
    i % 2 === 1 ? [work({ id, oldMemberships: [{ sourceId: 'total', position: i }] })] : []
  );
  const r = preview(rows, [source(visible, { oldOrder: ids, observedOrder: visible })]);
  assert.equal(r.rows.length, 5000);
  assert.equal(r.summary.counts.works.eligible, 4999);
  assert.equal(r.summary.counts.works.pending, 1);
});
