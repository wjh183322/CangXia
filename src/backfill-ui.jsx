import React, { useEffect, useState } from 'react';

const categories = { eligible: '可补入', pending: '待决定', skipped: '跳过', existing: '已有' };
const sections = {
  works: '作品',
  sources: '收藏来源',
  historySummaries: '旧历史摘要',
  sourceOrders: '实际读取顺序',
  attempts: '读取作业'
};
const fields = {
  id: '标识',
  workId: '作品 ID',
  type: '作品类型',
  title: '标题',
  author: '作者',
  category: '分类',
  exists: '服务库已有作品',
  reasons: '分类理由',
  old: '旧备份',
  current: '服务库',
  metadata: '作品资料',
  description: '说明',
  coAuthors: '共创作者',
  oldMemberships: '旧收藏归属',
  currentMemberships: '当前收藏归属',
  memberships: '归属判断',
  sourceId: '来源',
  position: '位置',
  oldPosition: '旧位置',
  oldPrevious: '旧位置的前一件',
  oldNext: '旧位置的后一件',
  after: '前方共同参照',
  before: '后方共同参照',
  observedPosition: '完整读取位置',
  currentPosition: '当前可见位置',
  currentAfterLeft: '当前前参照的后一件',
  currentBeforeRight: '当前后参照的前一件',
  observedAfterLeft: '平台前参照的后一件',
  observedBeforeRight: '平台后参照的前一件',
  proposedPosition: '建议插入位置',
  media: '媒体核验',
  archiveVerified: '归档已核实',
  expected: '预期主体资源',
  required: '旧清单必需资源',
  availableNumbers: '可用原图序号',
  missingNumbers: '缺失原图序号',
  missing: '缺少的资源',
  files: '文件',
  key: '资源标识',
  kind: '种类',
  size: '文件字节数',
  sha256: 'SHA-256',
  status: '核验状态',
  complete: '完整',
  disposition: '媒体判断',
  reason: '依据',
  issues: '核验问题',
  sourceState: '原作品状态',
  state: '状态',
  conflict: '证据冲突',
  evidence: '核验记录',
  origin: '出处',
  field: '证据字段',
  method: '核验方式',
  checkedAt: '核验时间',
  history: '旧逐件读取事实',
  runId: '旧作业',
  batchId: '批次',
  started: '开始时间',
  foundAt: '发现时间',
  tags: '标签',
  onlyOld: '旧库独有的手工标签',
  preserveCurrent: '保留当前手工决定',
  oldPlatform: '旧平台话题',
  currentPlatform: '当前平台话题',
  deletions: '人工移除保护',
  scope: '保护范围',
  revision: '决定版本'
};
const words = {
  ...categories,
  images: '图文',
  image: '原图',
  video: '视频',
  audio: '配乐',
  cover: '封面',
  'cover-hd': '高清封面',
  thumbnail: '缩略图',
  metadata: '元数据',
  verified: '已核实',
  invalid: '校验失败',
  missing: '缺失',
  available: '可访问',
  unavailable: '不可访问',
  unknown: '未知',
  old: '旧备份',
  current: '服务库',
  work: '作品',
  membership: '来源归属',
  asset: '指定文件',
  files: '文件',
  tags: '手工标签',
  account: '账号记录',
  platform: '平台',
  api: '详情接口',
  manual: '手工',
  sourceStatus: '作品核验状态',
  sourceAttempt: '最后核验尝试',
  remoteState: '旧状态标记',
  fill: '补充记录',
  returned: '再次返回',
  full: '完整读取',
  quick: '检查新增',
  sample: '抽样',
  matched: '命中已知作品',
  complete: '完整',
  insufficient: '完整读取记录待核对',
  'no-read': '没有可用的读取记录',
  'not-full-read': '非完整读取',
  shrink: '异常缩减',
  unfinished: '未完成',
  'run-mismatch': '作业身份不符',
  'page-evidence-missing': '缺少分页证据',
  end: '读到末页',
  'sample-limit': '达到样本上限',
  running: '执行中',
  partial: '部分完成',
  failed: '失败',
  paused: '已暂停',
  review: '需复核',
  interrupted: '已中断',
  done: '已完成'
};
const scopeName = (value) =>
  value === 'total'
    ? '总收藏'
    : typeof value === 'string' && value.startsWith('folder:')
      ? '收藏夹 ' + value.slice(7)
      : value;
function readLabel(id, kind, name) {
  if (id === 'total') return '总收藏读取';
  if (id?.startsWith('folder:'))
    return ['自建收藏夹读取', name !== id ? name : null, 'ID ' + id.slice(7)].filter(Boolean).join(' · ');
  if (kind === 'author') return ['作者作品读取', name, id && 'ID ' + id.slice(7)].filter(Boolean).join(' · ');
  if (kind === 'batch') return ['收藏读取批次', name].filter(Boolean).join(' · ');
  return ['读取来源未核实', name].filter(Boolean).join(' · ');
}

function valueLabel(value) {
  if (value === null || value === undefined) return '未记录';
  if (Array.isArray(value) || typeof value === 'object') return '无';
  if (typeof value === 'boolean') return value ? '是' : '否';
  return String(value);
}
function detailValue(path, value) {
  const key = path.filter((v) => typeof v === 'string').at(-1);
  if (typeof value === 'string') {
    if (['sourceId', 'currentMemberships'].includes(key)) return scopeName(value);
    if (['key', 'required', 'expected', 'missing'].includes(key) && /^image-\d+$/.test(value))
      return '原图 ' + (Number(value.slice(6)) + 1);
    if (
      [
        'key',
        'kind',
        'required',
        'expected',
        'missing',
        'type',
        'category',
        'disposition',
        'state',
        'origin',
        'scope',
        'status',
        'field',
        'method'
      ].includes(key)
    )
      return words[value] ?? value;
  }
  if (
    Number.isSafeInteger(value) &&
    ['position', 'oldPosition', 'observedPosition', 'currentPosition'].includes(key)
  )
    return '第 ' + (value + 1) + ' 位';
  return valueLabel(value);
}
function Details({ items }) {
  const rows = [];
  for (const { path, value, part, parts } of items) {
    const arrayLeaf = typeof path.at(-1) === 'number';
    const label = (arrayLeaf ? path.slice(0, -1) : path)
      .map((k) => (typeof k === 'number' ? '第 ' + (k + 1) + ' 项' : (fields[k] ?? k)))
      .join(' / ');
    const text = detailValue(path, value) + (parts ? '（分段 ' + part + '/' + parts + '）' : '');
    if (arrayLeaf && rows.at(-1)?.label === label) rows.at(-1).values.push(text);
    else rows.push({ label, values: [text] });
  }
  return (
    <dl>
      {rows.map(({ label, values }, i) => (
        <React.Fragment key={i}>
          <dt>{label}</dt>
          <dd style={{ overflowWrap: 'anywhere' }}>{values.join('、')}</dd>
        </React.Fragment>
      ))}
    </dl>
  );
}
function Pager({ page, pages, onPage }) {
  return (
    <div className="settings-actions">
      <button className="button secondary" disabled={page <= 1} onClick={() => onPage(page - 1)}>
        上一页
      </button>
      <span>
        第 {page} / {pages} 页
      </span>
      <button className="button secondary" disabled={page >= pages} onClick={() => onPage(page + 1)}>
        下一页
      </button>
    </div>
  );
}
function Summary({ summary: s }) {
  return (
    <details open>
      <summary>报告概览</summary>
      <p>
        封存来源 {s.source} · 账号 {s.uid} · 目标库 {s.libraryId}
      </p>
      <p>报告编号 {s.reportId}</p>
      <p style={{ overflowWrap: 'anywhere' }}>
        封存摘要 {s.seal} <br />
        登记清单 SHA-256 {s.manifestSha256}
      </p>
      {s.unavailable && <p role="status">{s.unavailable}</p>}
      {s.counts && (
        <table>
          <caption>差异分类计数</caption>
          <thead>
            <tr>
              <th scope="col">比较对象</th>
              {Object.values(categories).map((v) => (
                <th scope="col" key={v}>
                  {v}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {Object.entries({ works: '作品', memberships: '归属', files: '资源', history: '逐件历史' }).map(
              ([k, v]) => (
                <tr key={k}>
                  <th scope="row">{v}</th>
                  {Object.keys(categories).map((c) => (
                    <td key={c}>{s.counts[k]?.[c] ?? 0}</td>
                  ))}
                </tr>
              )
            )}
          </tbody>
        </table>
      )}
      {s.historyCoverage && (
        <p>
          收藏逐件事实 {s.historyCoverage.itemCount} 条。
          {s.historyCoverage.summaryCounts ? (
            <>
              旧摘要中，总收藏读取 {s.historyCoverage.summaryCounts.total} 条，自建收藏夹读取{' '}
              {s.historyCoverage.summaryCounts.folder} 条， 收藏读取批次 {s.historyCoverage.summaryCounts.batch}{' '}
              条。
              {s.historyCoverage.summaryCounts.author > 0 && (
                <>另有作者作品读取摘要 {s.historyCoverage.summaryCounts.author} 条，仅供查阅。</>
              )}
              {s.historyCoverage.summaryCounts.unknown > 0 && (
                <>另有来源未核实摘要 {s.historyCoverage.summaryCounts.unknown} 条。</>
              )}
            </>
          ) : (
            <>旧历史摘要 {s.historyCoverage.summaryCount} 条。</>
          )}
        </p>
      )}
    </details>
  );
}
function Work({ item: w, onDetail, onOriginal }) {
  return (
    <li>
      <strong>{w.title || w.workId}</strong> · {categories[w.category]}
      <div>
        {w.author && w.author + ' · '}
        {words[w.type] || '作品'} · ID {w.workId} · {w.exists ? '服务库已有记录' : '服务库缺少记录'}
      </div>
      {w.reason && <p>{w.reason}</p>}
      {w.type === 'images' && Number.isSafeInteger(w.expectedCount) && w.expectedCount > 0 && (
        <p>
          实有 {w.availableCount} / {w.expectedCount} 张
          {w.missingNumbers?.length > 0 &&
            '，缺第 ' +
              w.missingNumbers.join('、') +
              ' 张' +
              (w.missingCount > w.missingNumbers.length ? '（共缺 ' + w.missingCount + ' 张）' : '')}
        </p>
      )}
      <div className="settings-actions">
        <button className="button secondary" onClick={onDetail}>
          查看作品明细
        </button>
        {['video', 'images'].includes(w.type) && (
          <button className="text-button" onClick={onOriginal}>
            查看原作品
          </button>
        )}
      </div>
    </li>
  );
}
function EvidenceLine({ section, item: r }) {
  if (section === 'sources') {
    const c = r.coverage;
    return (
      <li>
        <strong>{readLabel(r.id, null, r.name)}</strong>
        <p>
          {words[c.status] || c.status} · {words[c.reason] || c.reason}
        </p>
        <p>
          旧库定位 {r.oldCount} 件 · 本轮实际返回 {r.observedCount} 件 · 当前可见 {r.visibleCount} 件
        </p>
        {c.runId && (
          <p>
            采用作业 {c.runId} · 批次 {c.batchId} · {c.started} · {c.pages} 页
          </p>
        )}
      </li>
    );
  }
  if (section === 'sourceOrders')
    return (
      <li>
        {readLabel(r.sourceId, null, r.sourceName)} · 第 {r.position + 1} 位 · 作品 {r.workId}
      </li>
    );
  if (section === 'attempts')
    return (
      <li>
        {readLabel(r.sourceId, null, r.sourceName)} · {words[r.mode] || r.mode} · {words[r.reason] || r.reason}
        <div>
          作业 {r.runId} · 批次 {r.batchId} · {r.started} · {words[r.status] || r.status}
          {r.outcome ? ' · ' + (words[r.outcome] || r.outcome) : ''}
        </div>
      </li>
    );
  const stats = {
    count: '记录数',
    checked: '已检查',
    rawCount: '平台条数',
    pages: '页数',
    newWorks: '新增',
    notReturned: '未再返回',
    historyCount: '历史数'
  };
  return (
    <li>
      <strong>{readLabel(r.sourceId, r.sourceKind, r.sourceName)}</strong> · {r.started || '时间未记录'}
      <div>
        作业 {r.runId || '未记录'} · 批次 {r.batchId || '未记录'}
      </div>
      <p>
        {Object.entries(stats)
          .filter(([k]) => r[k] != null)
          .map(([k, v]) => v + ' ' + r[k])
          .join(' · ')}
      </p>
      <p>
        {r.sourceKind === 'author'
          ? '作者作品读取仅供查阅，收藏补回单独核对各收藏来源。'
          : r.sourceKind === 'batch'
            ? '这是整个批次的摘要，各收藏来源的明细按子作业展示。'
            : !r.sourceId
              ? '此摘要无法归入具体读取来源。'
              : r.hasReadSummary === false
                ? '旧批次登记了该子作业，尚无实际读取摘要。'
                : r.detailCount
                  ? '可核实逐件明细 ' + r.detailCount + ' 条'
                  : '此摘要没有可核实的逐件明细'}
      </p>
    </li>
  );
}

function Report({ api, id, onClose }) {
  const [section, setSection] = useState('works'),
    [work, setWork] = useState(null),
    [pages, setPages] = useState({});
  const [data, setData] = useState(null),
    [error, setError] = useState(''),
    [revision, refresh] = useState(0);
  const [cancelling, setCancelling] = useState(false);
  const key = section === 'detail' ? 'detail:' + work.workId : section,
    page = pages[key] || 1;
  useEffect(() => {
    let live = true,
      timer;
    setData(null);
    setError('');
    async function read() {
      try {
        const result = await api.serverRehearsal({
          action: 'status',
          id,
          section,
          page,
          ...(section === 'detail' ? { workId: work.workId } : {})
        });
        if (!live) return;
        setData({ key, page, result });
        if (result.state === 'running') timer = setTimeout(read, 800);
      } catch (e) {
        if (live) {
          setData(null);
          setError(e.message);
        }
      }
    }
    read();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [api, id, section, key, page, revision]);
  const result = data?.key === key && data.page === page ? data.result : null;
  async function cancel() {
    setCancelling(true);
    try {
      await api.serverRehearsal({ action: 'cancel', id });
      refresh((x) => x + 1);
    } catch (e) {
      setData(null);
      setError(e.message);
    } finally {
      setCancelling(false);
    }
  }
  async function original(w) {
    try {
      await api.openOriginal(w.workId, { reportId: id });
    } catch (e) {
      setData(null);
      setError(e.message);
    }
  }
  return (
    <section aria-label="历史收藏差异报告">
      <button className="button secondary" onClick={onClose}>
        关闭报告
      </button>
      {error && (
        <p role="alert">
          {error} <button onClick={() => refresh((x) => x + 1)}>重新加载报告</button>
        </p>
      )}
      {!result && !error && <p role="status">正在加载报告…</p>}
      {result?.state === 'running' && (
        <p role="status">
          正在生成只读报告…{' '}
          <button disabled={cancelling} onClick={cancel}>
            取消生成
          </button>
        </p>
      )}
      {result && ['failed', 'interrupted'].includes(result.state) && (
        <p role="alert">{result.message || '生成报告时服务已中断'}。关闭报告后可重新生成。</p>
      )}
      {result?.state === 'done' && (
        <>
          <Summary summary={result.summary} />
          <div className="settings-actions" aria-label="报告内容">
            {Object.entries(sections).map(([k, v]) => (
              <button
                className="button secondary"
                aria-pressed={section === k}
                key={k}
                onClick={() => setSection(k)}
              >
                {v}
              </button>
            ))}
          </div>
          {section === 'detail' ? (
            <>
              <h4>
                {work.title} · 作品 {work.workId}
              </h4>
              <div className="settings-actions">
                <button onClick={() => setSection('works')}>返回作品列表</button>
                {['images', 'video'].includes(work.type) && (
                  <button onClick={() => original(work)}>查看原作品</button>
                )}
              </div>
              <Details items={result.items} />
            </>
          ) : (
            <>
              <h4>
                {sections[section]} · 共 {result.total} 条
              </h4>
              {!result.items.length ? (
                <p>暂无{sections[section]}记录。</p>
              ) : (
                <ul>
                  {result.items.map((r, i) =>
                    section === 'works' ? (
                      <Work
                        key={r.workId}
                        item={r}
                        onOriginal={() => original(r)}
                        onDetail={() => {
                          setWork(r);
                          setSection('detail');
                        }}
                      />
                    ) : (
                      <EvidenceLine key={i} section={section} item={r} />
                    )
                  )}
                </ul>
              )}
            </>
          )}
          <Pager
            page={result.page}
            pages={result.pages}
            onPage={(p) => setPages((prev) => ({ ...prev, [key]: p }))}
          />
        </>
      )}
    </section>
  );
}

function Reports({ api, onExit }) {
  const [list, setList] = useState(null),
    [listPage, setListPage] = useState(1),
    [revision, refresh] = useState(0);
  const [source, setSource] = useState(''),
    [scope, setScope] = useState(''),
    [job, setJob] = useState(''),
    [opened, setOpened] = useState('');
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  useEffect(() => {
    if (opened) return;
    let live = true;
    setList(null);
    setError('');
    api
      .serverRehearsal({ action: 'list', kind: 'backfill-preview', page: listPage })
      .then((r) => {
        if (!live) return;
        setList(r);
        setSource((old) => (r.sources.includes(old) ? old : r.sources.length === 1 ? r.sources[0] : ''));
        setJob((old) => (r.jobs.some((j) => j.id === old) ? old : r.jobs[0]?.id || ''));
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, [api, listPage, revision, opened]);
  async function generate() {
    setBusy(true);
    setError('');
    try {
      const tokens = scope
        .trim()
        .split(/[\s,，、]+/)
        .filter(Boolean);
      const sourceIds = [
        ...new Set(tokens.map((t) => (t === '总收藏' ? 'total' : /^\d{1,30}$/.test(t) ? 'folder:' + t : t)))
      ];
      if (sourceIds.some((s) => !/^folder:\d{1,30}$/.test(s) && s !== 'total'))
        throw Error('请输入总收藏或收藏夹 ID，多个来源用逗号分隔。');
      const r = await api.serverRehearsal({
        action: 'backfill-preview',
        source,
        ...(sourceIds.length ? { sourceIds } : {})
      });
      setListPage(1);
      setJob(r.id);
      setOpened(r.id);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  if (opened)
    return (
      <Report
        key={opened}
        api={api}
        id={opened}
        onClose={() => {
          setList(null);
          setOpened('');
        }}
      />
    );
  return (
    <section className="backup-form" aria-label="历史收藏补回报告">
      <h4>历史收藏补回报告</h4>
      <p>比较一份封存备份与当前服务库，查看逐件差异。生成和查看报告都只读。</p>
      {list && (
        <>
          <p>
            账号 {list.uid} · 目标库 {list.libraryId}
          </p>
          <label>
            已封存来源
            <select value={source} onChange={(e) => setSource(e.target.value)} disabled={busy}>
              <option value="">选择一份旧备份</option>
              {list.sources.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </label>
          <label>
            收藏范围
            <input
              value={scope}
              onChange={(e) => setScope(e.target.value)}
              disabled={busy}
              placeholder="留空比较全部；也可输入总收藏、收藏夹 ID"
            />
          </label>
          <button className="button primary" disabled={busy || !source} onClick={generate}>
            生成只读报告
          </button>
          {!list.sources.length && <p>当前没有已登记的封存来源。</p>}
          <h4>报告记录</h4>
          {!list.jobs.length ? (
            <p>暂无历史收藏报告。</p>
          ) : (
            <>
              <label>
                已生成的报告
                <select value={job} onChange={(e) => setJob(e.target.value)}>
                  {list.jobs.map((j) => (
                    <option key={j.id} value={j.id}>
                      {j.started} · {j.source} · {j.id}
                    </option>
                  ))}
                </select>
              </label>
              <button className="button secondary" disabled={busy || !job} onClick={() => setOpened(job)}>
                打开报告
              </button>
              <Pager page={list.page} pages={list.pages} onPage={setListPage} />
            </>
          )}
        </>
      )}
      {!list && !error && <p role="status">正在读取已登记的备份和报告…</p>}
      {error && (
        <p role="alert">
          {error} <button onClick={() => refresh((x) => x + 1)}>重新加载</button>
        </p>
      )}
      <button className="text-button" disabled={busy} onClick={onExit}>
        收起历史收藏报告
      </button>
    </section>
  );
}
export function BackfillReports({ api }) {
  const [open, setOpen] = useState(false);
  return open ? (
    <Reports api={api} onExit={() => setOpen(false)} />
  ) : (
    <button className="button secondary" onClick={() => setOpen(true)}>
      历史收藏补回报告
    </button>
  );
}
