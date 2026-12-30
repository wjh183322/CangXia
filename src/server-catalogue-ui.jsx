import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChoiceList, TagChoices } from './library-ui.jsx';
import { serverSourceState } from '../shared/source-state.mjs';

export const serverSourceLabels = {
  all:'不限', available:'正常', unavailable:'已失效', unknown:'暂无法确认', unchecked:'未核验'
};

export function ServerSourceStatus({ work }) {
  const {sourceStatus: verdict, sourceAttempt: attempt, lastRead} = work;
  const state = serverSourceState(work);
  const time = value => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN') : '';
  const verified = ['available','unavailable'].includes(verdict?.state) && verdict.state === state;
  const recent = attempt?.state === 'unknown' ? attempt : verdict?.state === 'unknown' ? verdict : null;
  return <div className="source-status-box">
    <strong>原作品状态：{serverSourceLabels[state]}</strong>
    {lastRead && <small>最近读取：{lastRead.name || lastRead.sourceId} · {time(lastRead.checkedAt)}</small>}
    {state === 'available' && !verified && <small>列表中可见，尚未单独核验。</small>}
    {verified && verdict.reason && <p>{verdict.reason}</p>}
    {verified && time(verdict.checkedAt) &&
      <small>{verdict.method === 'manual' ? '手动标记' : '核验时间'}：{time(verdict.checkedAt)}</small>}
    {recent && <small>最近核验未能确认{time(recent.checkedAt) && ' · ' + time(recent.checkedAt)}
      {recent.reason && ' · ' + recent.reason}{verified && '（保留此前结论）'}</small>}
  </div>;
}

export {ServerGridCover} from './server-grid-cover.jsx';

export function useSearchInput(delayed, scope) {
  const [draft, setDraft] = useState('');
  const [query, setQuery] = useState('');
  const [composing, setComposing] = useState(false);
  const previousScope = useRef(scope);
  useEffect(() => {
    const changed = previousScope.current !== scope;
    previousScope.current = scope;
    if (composing || draft === query) return;
    if (!delayed || !draft || changed) { setQuery(draft); return; }
    const timer = setTimeout(() => setQuery(draft), 200);
    return () => clearTimeout(timer);
  }, [draft, query, composing, delayed, scope]);
  const clear = () => { setComposing(false); setDraft(''); setQuery(''); };
  return {draft, query, clear, pending: composing || draft !== query, bindings: {
    value: draft,
    onChange: e => { const value = e.target.value; if (!value) clear(); else setDraft(value); },
    onCompositionStart: () => setComposing(true),
    onCompositionEnd: e => { setComposing(false); setDraft(e.currentTarget.value); setQuery(e.currentTarget.value); }
  }};
}

export {useCatalogue} from './server-catalogue.mjs';

export function CatalogueChoices({ api, source, filter, kind, value, onChange, mode, onMode, onError }) {
  const [query, setQuery] = useState(''),
    [page, setPage] = useState(1),
    [loaded, setLoaded] = useState(null);
  const active = useRef(null);
  const key = JSON.stringify([source, filter, kind, query, page]);
  const view = useMemo(() => ({key, api}), [key, api]);
  // NAS builds the complete author list before applying the dialog's word
  // and page. Let it finish once, then ask NAS for the latest verified page.
  // A work keyword can itself require a long scan. Let the existing
  // cancellation path handle that case and live download filters.
  const reusable = kind === 'authors' && !filter?.query &&
    (filter?.downloaded ?? 'all') === 'all' && filter?.content !== 'partial';
  const scope = reusable ? JSON.stringify([source, filter, kind]) : key;
  useEffect(() => () => active.current?.cancel(), [api, scope]);
  useEffect(() => {
    let current = true;
    async function load() {
      const previous = active.current;
      if (previous) {
        // Repeated edits must not keep a stalled request alive indefinitely.
        previous.timer ??= setTimeout(previous.cancel, 1000);
        await previous.done;
      }
      if (!current) return;
      const id = crypto.randomUUID();
      const {promise:done, resolve} = Promise.withResolvers();
      const request = {done, cancel() {
        if (active.current !== request) return;
        finish();
        void api.cancelCatalogueSearch?.(id)?.catch(()=>{});
      }};
      function finish() {
        clearTimeout(request.timer);
        if (active.current === request) active.current = null;
        resolve();
      }
      active.current = request;
      try {
        const report = await api.catalogueChoices({ source, filter, kind, query, page }, id);
        if (current) setLoaded({ view, report });
      } catch (error) {
        if (current) onError(error.message);
      } finally {
        finish();
      }
    }
    void load();
    return () => { current = false; };
  }, [view]);
  const report = loaded?.view === view ? loaded.report : null,
    items = report?.items ?? [];
  const search = {
    search: query,
    onSearch: (text) => {
      setQuery(text);
      setPage(1);
    }
  };
  return (
    <>
      {kind === 'authors' ? (
        <ChoiceList
          {...search}
          values={query ? items : [['', '所有作者'], ...items]}
          selected={value}
          onChange={(id) => onChange(id, items.find(([key]) => key === id)?.[1] || '所有作者')}
        />
      ) : (
        <TagChoices
          {...search}
          values={items.map(([id]) => id)}
          selected={value}
          onChange={onChange}
          mode={mode}
          onMode={onMode}
        />
      )}
      {(page > 1 || report?.hasMore) && (
        <div className="pagination">
          <button disabled={page === 1} onClick={() => setPage(page - 1)}>
            上一页
          </button>
          <span>{page}</span>
          <button disabled={!report?.hasMore} onClick={() => setPage(page + 1)}>
            下一页
          </button>
        </div>
      )}
    </>
  );
}

export function LibrarySourceBadge({work}) {
  const sources = work.recordSources ?? [];
  const categories = [];
  if (sources.some(key => !key.startsWith('author:'))) categories.push('收藏');
  if (sources.some(key => key.startsWith('author:'))) categories.push('作者');
  const label = categories.join(' · ') || (work.recordVisible ? '无来源归属' : '已保留文件');
  return <span className="nas-source-badge">{label}</span>;
}
