// Project the two private inputs into read-only report rows. Never copy a work body or a run summary.
const scopeId = (id) => id === 'total' || /^folder:\d{1,30}$/.test(id);
const assetKey = (id) =>
  typeof id === 'string' &&
  /^(?:video|image-\d{1,6}|cover(?:-hd(?:-[a-f0-9]{16})?)?|thumbnail|audio|metadata)$/.test(id);
const unique = (items) => [...new Set(items)];
const totals = () => ({ eligible: 0, pending: 0, skipped: 0, existing: 0 });
const credential =
  /(?:cookie|authorization|password|passwd|token(?:default)?|secret(?:[. _-]?key)?|session(?:[. _-]?id(?:[. _-]?ss)?|[. _-]?key)?|sid[. _-]?(?:tt|guard)|uid[. _-]?tt(?:[. _-]?ss)?|(?:api|access|private|auth)[. _-]?key(?:[. _-]?id)?|jwt|credentials?|凭据|令牌|口令|密码)["']?\s*[:=：]/i;
function display(value) {
  if (typeof value !== 'string') return '';
  if (
    credential.test(value) ||
    /(?:\w+:\/\/|\b(?:file:|www\.)|[a-z]:[\\/]|\\|(?<!\d)\/|\/(?!\d)|\b(?:bearer|basic)\s+\S+|-----\s*(?:BEGIN|END)\s+[^-]*?PRIVATE KEY\s*-----)/i.test(
      value
    )
  )
    return '已隐去私有信息';
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 2048);
}
const timestamp = (v) =>
  typeof v === 'number' && Number.isSafeInteger(v)
    ? v
    : typeof v === 'string' &&
        /^\d{4}-\d\d-\d\d(?:[T ][\d:.+Z-]+)?$/.test(v) &&
        Number.isFinite(Date.parse(v))
      ? v
      : null;
const ident = (v) =>
  typeof v === 'string' && /^[a-zA-Z0-9_.:-]{1,160}$/.test(v) && !credential.test(v) ? v : null;
const rank = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
const positions = (ids) => new Map(ids.map((id, i) => [id, i]));

function indexSource(s) {
  const visible = positions(s.visibleOrder),
    observed = positions(s.observedOrder),
    old = positions(s.oldOrder);
  const left = [],
    right = [];
  let anchor = null;
  for (const id of s.oldOrder) {
    left.push(anchor);
    if (visible.has(id) && observed.has(id)) anchor = id;
  }
  anchor = null;
  for (let i = s.oldOrder.length - 1; i >= 0; --i) {
    right[i] = anchor;
    const id = s.oldOrder[i];
    if (visible.has(id) && observed.has(id)) anchor = id;
  }
  return { s, visible, observed, old, left, right };
}
function membership(id, m, present, removed, source) {
  const { s, old, observed, visible, left, right } = source;
  const i = old.get(id),
    after = left[i] ?? null,
    before = right[i] ?? null;
  const result = {
    id: s.id + '/' + id,
    sourceId: s.id,
    category: 'pending',
    oldPosition: m.position,
    oldPrevious: s.oldOrder[i - 1] ?? null,
    oldNext: s.oldOrder[i + 1] ?? null,
    after,
    before,
    observedPosition: observed.get(id) ?? null,
    currentPosition: visible.get(id) ?? null,
    currentAfterLeft: s.visibleOrder[visible.get(after) + 1] ?? null,
    currentBeforeRight: s.visibleOrder[visible.get(before) - 1] ?? null,
    observedAfterLeft: s.observedOrder[observed.get(after) + 1] ?? null,
    observedBeforeRight: s.observedOrder[observed.get(before) - 1] ?? null,
    proposedPosition: null
  };
  function decide(category, reason) {
    return { ...result, category, reason };
  }
  if (removed) return decide('skipped', '该来源有明确的移除决定');
  if (present) return decide('existing', '服务库已登记同一作品的该来源归属');
  if (s.coverage.status !== 'complete') return decide('pending', '此来源缺少可核实的从头到末页读取记录');
  if (m.position === null || i === undefined) return decide('pending', '旧库未核实此作品的位置');
  if (observed.has(id) || visible.has(id)) return decide('pending', '作品的读取位置与当前归属记录不一致');
  if (!after && !before) return decide('pending', '旧顺序与两份当前序列均可对照的作品不足');
  if (!after || !before) return decide('pending', '仅有单侧共同参照');
  if (visible.get(after) >= visible.get(before) || observed.get(after) >= observed.get(before))
    return decide('pending', '前后参照在当前可见顺序或平台读取顺序中倒置');
  if (visible.get(before) !== visible.get(after) + 1 || observed.get(before) !== observed.get(after) + 1)
    return decide('pending', '前后参照之间还有作品，无法唯一确定插入位置');
  result.proposedPosition = { after, before, oldPosition: m.position };
  return decide('eligible', '前后共同参照在完整读取和当前可见顺序中都相邻');
}

// Match affirmative verdicts recorded by the work detail parser. A diagnostic
// that merely discusses a deletion marker is not a verdict.
function confirmsUnavailable(method, reason) {
  if (method !== 'platform' && method !== 'api') return false;
  return (
    reason === '平台返回明确的作品删除标记' ||
    /^原作品当前不可访问，平台未提供(?:具体原因|作品详情)$/.test(reason) ||
    /^(?:平台明确提示|平台提示：)?(?:作品|视频)(?:已(?:被)?删除|不存在|已下架)(?:（代码 \d+）)?[。！!]?$/.test(
      reason
    ) ||
    /^(?:隐私限制，当前账号无法查看此作品。平台提示：由于对方隐私设置[，,]\s*无法查看|权限限制或已删除，当前无法观看。平台提示：因作品权限或已被删除[，,]\s*无法观看)(?:[，,]\s*去看看其他作品吧)?[。！!]?$/.test(
      reason
    )
  );
}
function originalState(w) {
  const facts = [];
  for (const [origin, body] of [
    ['old', w.old],
    ['current', w.current]
  ]) {
    if (!body) continue;
    for (const [field, record] of [
      ['sourceStatus', body.sourceStatus],
      ['sourceAttempt', body.sourceAttempt]
    ]) {
      if (!record) continue;
      const checkedAt = timestamp(record.checkedAt),
        method = ident(record.method);
      const reason = display(record.reason);
      const trusted =
        checkedAt !== null &&
        ['platform', 'api', 'browser', 'page', 'manual'].includes(method) &&
        reason &&
        reason !== '已隐去私有信息' &&
        reason !== '旧端诊断明细已隐去' &&
        !/登录|验证码|限流|频繁|超时|连接失败|请求失败|访问失败|重试|未再返回|未再出现|未读到|未返回对应|缺席|无法确认|不能确认|无法判定|不确定|疑似|可能|rate.?limit|captcha|timeout|login|network/i.test(
          reason
        );
      facts.push({
        origin,
        field,
        checkedAt,
        method,
        reason,
        state:
          trusted &&
          (record.state === 'available' ||
            (record.state === 'unavailable' && confirmsUnavailable(method, reason)))
            ? record.state
            : 'unknown'
      });
    }
    if (!body.sourceStatus && !body.sourceAttempt && body.remoteState) {
      const checkedAt = timestamp(body.checkedAt);
      // Old list parsers also marked a returned record available without obtaining usable media.
      const withResource =
        (Array.isArray(body.videoUrls) &&
          body.videoUrls.some((u) => typeof u === 'string' && /^https:\/\//i.test(u))) ||
        (Array.isArray(body.images) &&
          body.images.some(
            (image) =>
              Array.isArray(image?.urls) &&
              image.urls.some((u) => typeof u === 'string' && /^https:\/\//i.test(u))
          ));
      const available = body.remoteState === 'available' && checkedAt !== null && withResource;
      facts.push({
        origin,
        field: 'remoteState',
        method: null,
        checkedAt,
        state: available ? 'available' : 'unknown',
        reason: available ? '带核验时间的作品记录含平台媒体引用' : '旧状态标记缺少可核实的作品级依据'
      });
    }
  }
  const ms = (t) => (typeof t === 'number' ? t : Date.parse(t));
  const dated = facts.filter((f) => f.checkedAt !== null);
  const latest = dated.length ? Math.max(...dated.map((f) => ms(f.checkedAt))) : null;
  const decisive = facts.filter((f) => f.checkedAt === null || ms(f.checkedAt) === latest);
  const states = unique(decisive.map((f) => f.state));
  return { state: states.length === 1 ? states[0] : 'unknown', conflict: states.length > 1, evidence: facts };
}

function expectedImages(w, required) {
  const counts = new Map(),
    indices = new Set(),
    lists = [];
  let invalid = false;
  for (const [origin, body] of [['旧库', w.old], ['服务库', w.current]]) {
    if (!body) continue;
    const declared = body.mediaQuality?.identities?.imageCount;
    if (declared !== undefined) {
      if (Number.isSafeInteger(declared) && declared > 0 && declared <= 10000) {
        counts.set(origin + '登记', declared);
        for (let i = 0; i < declared; i++) indices.add(i);
      } else invalid = true;
    }
    if (Array.isArray(body.images))
      lists.push([origin + '原图列表', body.images.map((im, i) => im?.index ?? i)]);
  }
  lists.push(['旧必需文件清单', required.filter((k) => k.startsWith('image-')).map((k) => Number(k.slice(6)))]);
  for (const [label, list] of lists) {
    if (!list.length) continue;
    counts.set(label, list.length);
    const seen = new Set();
    for (const i of list) {
      if (!Number.isSafeInteger(i) || i < 0 || i >= 10000) {
        invalid = true;
        continue;
      }
      if (i >= list.length || seen.has(i)) invalid = true;
      seen.add(i);
      indices.add(i);
    }
  }
  return {
    keys: [...indices].sort((a, b) => a - b).map((i) => 'image-' + i),
    conflict: invalid || new Set(counts.values()).size > 1,
    counts
  };
}
function inspectMedia(w, sourceState) {
  const required = unique(w.requiredKeys.filter(assetKey)),
    issues = [...w.mediaIssues.map(display)];
  if (w.requiredKeys.some((k) => !assetKey(k))) issues.push('旧必需资源清单含无法识别的身份');
  if (!w.archiveVerified) issues.push('旧归档位置或媒体根目录未核实');
  for (const issue of w.currentMediaIssues) issues.push(display(issue.reason));
  const fileProtection = w.deletions.some((d) => d.scope === 'files');
  const protectedKeys = new Set(w.deletions.filter((d) => d.scope === 'asset').map((d) => d.key));
  const old = new Map(),
    current = new Map(),
    files = [];
  function group(map, a) {
    if (!assetKey(a.key)) {
      issues.push('无法识别登记的资源身份');
      return;
    }
    const list = map.get(a.key) ?? [];
    if (!list.some((x) => x.sha256 === a.sha256 && x.kind === a.kind && x.status === a.status)) list.push(a);
    map.set(a.key, list);
  }
  for (const a of w.assets) group(old, a);
  for (const a of w.currentAssets) group(current, a);
  const project = (a) => ({
    kind: ['image', 'video', 'metadata', 'audio'].includes(a.kind) ? a.kind : null,
    size: rank(a.size),
    sha256: /^[a-f0-9]{64}$/.test(a.sha256) ? a.sha256 : null
  });
  const verifiedKeys = new Set();
  for (const key of unique([...old.keys(), ...current.keys()])) {
    const prior = old.get(key) ?? [],
      present = current.get(key) ?? [];
    const good = prior.filter((a) => a.status === 'verified');
    const hashes = new Set([...good, ...present].map((a) => a.kind + '/' + a.sha256 + '/' + a.size));
    const expectedKind = ['video', 'audio', 'metadata'].includes(key) ? key : 'image';
    const protectedFile = fileProtection || protectedKeys.has(key);
    const invalid =
      prior.some((a) => a.status === 'invalid') || [...good, ...present].some((a) => a.kind !== expectedKind);
    if (good.length || present.length) verifiedKeys.add(key);
    let category, reason;
    if (protectedFile && prior.length) {
      category = 'skipped';
      reason = '文件受明确移除决定保护';
    } else if (hashes.size > 1 || invalid) {
      category = 'pending';
      reason = hashes.size > 1 ? '同一资源身份的种类或内容摘要冲突' : '文件种类或完整性校验未通过';
      issues.push(reason + '（' + key + '）');
    } else if (present.length) {
      category = 'existing';
      reason = good.length ? '资源种类、序号与内容摘要一致' : '服务库已有核实文件';
    } else if (good.length) {
      category = 'eligible';
      reason = '旧归档中有服务库缺少的已核实资源';
    } else {
      category = 'pending';
      reason = '已检查封存位置，旧记录对应的文件缺失';
    }
    files.push({
      id: w.id + '/' + key,
      key,
      category,
      reason,
      old: prior.map((a) => ({ ...project(a), status: a.status, reason: display(a.reason) })),
      current: present.map(project)
    });
  }
  const types = new Set([w.old?.type, w.current?.type].filter(Boolean));
  const images = types.has('images');
  if (types.size > 1) issues.push('旧库与服务库登记的作品类型不一致');
  const album = images ? expectedImages(w, required) : null;
  if (album?.conflict) {
    const counts = [...album.counts].map(([label, n]) => label + ' ' + n + ' 张').join('、');
    issues.push('原图张数或序号的登记证据不一致' + (counts ? '（' + counts + '）' : ''));
  }
  const expected = [...(album?.keys ?? []), ...(types.has('video') ? ['video'] : [])];
  const expectedKeys = new Set(expected);
  const missing = expected.filter((k) => !verifiedKeys.has(k));
  const originals = [...verifiedKeys].filter((k) => /^image-\d+$/.test(k));
  const availableNumbers = originals.map((k) => Number(k.slice(6)) + 1).sort((a, b) => a - b);
  const missingNumbers = missing.filter((k) => k.startsWith('image-')).map((k) => Number(k.slice(6)) + 1);
  const hasMedia = [...verifiedKeys].some((k) => k !== 'metadata');
  const claimed = required.some((k) => k !== 'metadata') || [...old.keys()].some((k) => k !== 'metadata');
  const complete = types.size === 1 && !album?.conflict && expected.length > 0 && !missing.length;
  if (
    (images && verifiedKeys.has('video')) ||
    (!images && originals.length) ||
    (images && expected.length && originals.some((k) => !expectedKeys.has(k)))
  )
    issues.push('归档的主体资源与作品的类型或预期序号不符');
  if (
    complete &&
    files.some((f) => f.category === 'skipped' && !f.current.length && expectedKeys.has(f.key)) &&
    sourceState.state !== 'available'
  )
    issues.push('离线浏览依赖受移除决定保护的主体文件');
  if (sourceState.conflict) issues.push('同一作品的原作状态证据矛盾');
  let disposition = 'eligible',
    reason;
  if (issues.length) {
    disposition = 'pending';
    reason = unique(issues).join('；');
  } else if (complete) reason = '已核实完整主体媒体';
  else if (!hasMedia && sourceState.state === 'unavailable') {
    disposition = 'skipped';
    reason = '作品级证据已确认原作不可访问，已核实的归档没有媒体';
  } else if (!hasMedia && !claimed && sourceState.state === 'available')
    reason = '原作可访问，旧库仅有读取记录';
  else {
    disposition = 'pending';
    if (images && !expected.length && (claimed || hasMedia)) reason = '图文的预期原图张数未知';
    else if (hasMedia && !originals.length && !verifiedKeys.has('video'))
      reason = '仅有辅助媒体，缺少可核实的主体';
    else if (missingNumbers.length && originals.length)
      reason = '图文原图不完整，缺第 ' + missingNumbers.join('、') + ' 张';
    else if (claimed || hasMedia) reason = '登记的主体媒体不完整';
    else reason = '缺少主体媒体，也缺少可信的原作可访问状态';
  }
  return {
    archiveVerified: w.archiveVerified,
    expected,
    required,
    availableNumbers,
    missingNumbers,
    missing,
    files,
    complete,
    disposition,
    reason,
    issues: unique(issues)
  };
}

function historyFact(f) {
  return {
    runId: ident(f.runId),
    workId: f.workId,
    sourceId: f.sourceId,
    kind: ident(f.kind),
    position: rank(f.position),
    started: timestamp(f.started),
    foundAt: timestamp(f.foundAt),
    batchId: ident(f.batchId)
  };
}
function compareHistory(w, scope) {
  const key = (h) => JSON.stringify([h.sourceId, h.runId, h.workId]);
  const current = new Map(
    w.currentHistory.filter((h) => scope.has(h.sourceId)).map((h) => [key(h), historyFact(h)])
  );
  const history = new Map();
  for (const fact of w.history) {
    if (!scope.has(fact.sourceId)) continue;
    const h = historyFact(fact),
      id = key(h),
      previous = current.get(id),
      prior = history.get(id);
    const equal = (other) => Object.keys(h).every((k) => other[k] === h[k]);
    const conflict =
      (previous && !equal(previous)) || (prior && (!equal(prior) || prior.category === 'pending'));
    const category =
      conflict || !h.runId || !h.started || !h.kind ? 'pending' : previous ? 'existing' : 'eligible';
    const reason =
      category === 'pending'
        ? '同一旧读取事实缺少可核实的身份、时间，或内容有冲突'
        : previous
          ? '服务库已有同一批次和作品的逐件记录'
          : '旧库保留了可核实的逐件读取记录';
    history.set(id, { ...h, id, category, reason });
  }
  return [...history.values()];
}
function compareTags(w) {
  const list = (tags) =>
    unique((Array.isArray(tags) ? tags : []).filter((t) => typeof t === 'string').map(display));
  const old = list(w.oldTags),
    current = list(w.currentTags),
    have = new Set(current);
  const onlyOld = old.filter((t) => !have.has(t));
  const preserveCurrent = w.currentTagsVersion > 0 || w.deletions.some((d) => d.scope === 'tags');
  return {
    old,
    current,
    onlyOld,
    preserveCurrent,
    category: !onlyOld.length ? 'existing' : preserveCurrent ? 'skipped' : 'eligible',
    reason: preserveCurrent
      ? '保留当前手工编辑、主动清空或移除标签的决定'
      : onlyOld.length
        ? '旧库含独有的手工标签'
        : '没有需要补充的手工标签',
    oldPlatform: list(w.old?.tags),
    currentPlatform: list(w.current?.tags)
  };
}
function classify(w, scope) {
  const oldMemberships = w.oldMemberships.filter((m) => scope.has(m.sourceId));
  const currentMemberships = unique(w.currentMemberships.filter(scopeId));
  const deletions = w.deletions
    .filter((d) => !d.sourceId || scope.has(d.sourceId))
    .map((d) => ({
      scope: ident(d.scope),
      origin: ident(d.origin),
      reason: display(d.reason),
      ...(d.sourceId ? { sourceId: d.sourceId } : {}),
      ...(assetKey(d.key) ? { key: d.key } : {}),
      ...(rank(d.revision) !== null ? { revision: d.revision } : {})
    }));
  const history = compareHistory(w, scope);
  // A global file, tag or work protection cannot establish collection ownership.
  if (
    !oldMemberships.length &&
    !history.length &&
    !currentMemberships.some((id) => scope.has(id)) &&
    !deletions.some((d) => d.scope === 'membership' && scope.has(d.sourceId))
  )
    return null;
  const old = new Map(oldMemberships.map((m) => [m.sourceId, m])),
    present = new Set(currentMemberships);
  const removed = new Set(deletions.filter((d) => d.scope === 'membership').map((d) => d.sourceId));
  const memberships = unique([...old.keys(), ...removed]).map((sourceId) =>
    membership(
      w.id,
      old.get(sourceId) ?? { sourceId, position: null },
      present.has(sourceId),
      removed.has(sourceId),
      scope.get(sourceId)
    )
  );
  const sourceState = originalState(w),
    media = inspectMedia(w, sourceState),
    tags = compareTags(w);
  const reasons = [];
  let category, hold;
  const hasKnownSource = memberships.some((m) => m.category === 'eligible' || m.category === 'existing');
  const hasDifference = [...memberships, ...media.files, ...history, tags].some(
    (r) => r.category === 'eligible' || r.category === 'pending'
  );
  if (deletions.some((d) => d.scope === 'work' || d.scope === 'account')) {
    category = hold = 'skipped';
    reasons.push('整件作品受明确移除决定保护');
  } else if (w.current && !hasDifference && !media.issues.length) {
    category = 'existing';
    reasons.push('服务库已具备旧记录中可补充的内容');
  } else if (!w.current && memberships.length && memberships.every((m) => m.category === 'skipped')) {
    category = hold = 'skipped';
    reasons.push('所有旧收藏归属均受明确移除决定保护');
  } else if (!w.old && !w.current && !removed.size) {
    category = hold = 'pending';
    reasons.push('缺少可核实的作品记录');
  } else if (media.disposition !== 'eligible') {
    category = hold = media.disposition;
    reasons.push(media.reason);
  } else if (!w.current && !hasKnownSource) {
    category = hold = 'pending';
    reasons.push(memberships.length ? '旧归属均未能确定可补入的位置' : '没有可核实的位置与收藏来源');
  } else {
    const parts = [...memberships, ...media.files, ...history, tags];
    const differences = parts.filter((r) => r.category === 'eligible');
    if (differences.length || !w.current) {
      category = 'eligible';
      reasons.push(...differences.map((r) => r.reason), media.reason);
    } else if (parts.some((r) => r.category === 'pending')) {
      category = 'pending';
      reasons.push(...parts.filter((r) => r.category === 'pending').map((r) => r.reason));
    } else {
      category = 'existing';
      reasons.push('服务库已具备可核实的旧内容');
    }
  }
  if (hold) {
    for (const part of [...memberships, ...media.files, ...history, tags]) {
      if (part.category === 'eligible' || (hold === 'skipped' && part.category === 'pending')) {
        part.category = hold;
        part.reason += '。' + reasons[0];
      }
      if ('proposedPosition' in part) part.proposedPosition = null;
    }
  }
  if (category === 'pending' || !hasKnownSource)
    reasons.push(...memberships.filter((m) => m.category === 'pending').map((m) => m.reason));
  const metadata = (b) => ({
    title: display(b?.title) || display(b?.name),
    description: display(b?.description) || display(b?.caption),
    author: display(b?.author?.nickname),
    coAuthors: (Array.isArray(b?.coAuthors) ? b.coAuthors : [])
      .map((a) => display(a?.nickname))
      .filter(Boolean)
  });
  const legacy = metadata(w.old),
    live = metadata(w.current);
  return {
    id: 'work:' + w.id,
    workId: w.id,
    title: live.title || legacy.title || w.id,
    type: ident(w.current?.type ?? w.old?.type),
    author: live.author || legacy.author,
    metadata: { old: legacy, current: w.current ? live : null },
    exists: !!w.current,
    category,
    reasons: unique(reasons),
    oldMemberships: oldMemberships.map((m) => ({ sourceId: m.sourceId, position: rank(m.position) })),
    currentMemberships,
    memberships,
    media,
    sourceState,
    history,
    tags,
    deletions
  };
}
function publicCoverage(c) {
  const attempt = (a) => ({
    runId: ident(a.runId),
    batchId: ident(a.batchId),
    started: timestamp(a.started),
    mode: ident(a.mode),
    outcome: ident(a.outcome),
    status: ident(a.status),
    batchStatus: ident(a.batchStatus),
    reason: ident(a.reason)
  });
  return {
    status: ident(c.status),
    reason: ident(c.reason),
    runId: ident(c.runId),
    batchId: ident(c.batchId),
    started: timestamp(c.started),
    pages: rank(c.pages),
    attempts: c.attempts.map(attempt)
  };
}
export function classifyBackfill(evidence) {
  const scope = new Map(evidence.sources.filter((s) => scopeId(s.id)).map((s) => [s.id, indexSource(s)]));
  const rows = [],
    sources = [],
    sourceOrders = [],
    historySummaries = [];
  const counts = { works: totals(), memberships: totals(), files: totals(), history: totals() };
  for (const { s } of scope.values()) {
    const sourceName = display(s.name);
    sources.push({
      id: s.id,
      name: sourceName,
      coverage: publicCoverage(s.coverage),
      oldCount: s.oldOrder.length,
      observedCount: s.observedOrder.length,
      visibleCount: s.visibleOrder.length
    });
    for (const [position, workId] of s.observedOrder.entries())
      sourceOrders.push({ sourceId: s.id, sourceName, workId, position });
  }
  for (const w of evidence.works) {
    const row = classify(w, scope);
    if (!row) continue;
    rows.push(row);
    counts.works[row.category]++;
    for (const m of row.memberships) counts.memberships[m.category]++;
    for (const a of row.media.files) counts.files[a.category]++;
    for (const h of row.history) counts.history[h.category]++;
  }
  rows.sort(
    (a, b) => a.workId.length - b.workId.length || (a.workId < b.workId ? -1 : a.workId > b.workId ? 1 : 0)
  );
  const detailCounts = new Map(),
    summaryCounts = { total: 0, folder: 0, batch: 0, author: 0, unknown: 0 };
  for (const row of rows)
    for (const h of row.history) {
      const key = JSON.stringify([h.sourceId, h.runId]);
      detailCounts.set(key, (detailCounts.get(key) ?? 0) + 1);
    }
  for (const item of evidence.historySummaries) {
    const s = item.summary,
      sourceId = item.sourceId,
      runId = ident(item.runId);
    const sourceKind = scopeId(sourceId)
      ? sourceId === 'total'
        ? 'total'
        : 'folder'
      : ['batch', 'author'].includes(item.sourceKind)
        ? item.sourceKind
        : 'unknown';
    const isCollection = sourceKind === 'folder' || sourceKind === 'total';
    if (isCollection && !scope.has(sourceId)) continue;
    summaryCounts[sourceKind]++;
    historySummaries.push({
      sourceKind,
      sourceId:
        isCollection || (sourceKind === 'author' && /^author:[A-Za-z0-9_-]{1,240}$/.test(sourceId))
          ? sourceId
          : null,
      sourceName: display(item.sourceName || scope.get(sourceId)?.s.name || s.name),
      hasReadSummary: s.hasReadSummary !== false,
      runId,
      started: timestamp(item.started),
      batchId: ident(s.batchId),
      detailCount: isCollection ? (detailCounts.get(JSON.stringify([sourceId, runId])) ?? 0) : null,
      complete: typeof s.complete === 'boolean' ? s.complete : null,
      ...Object.fromEntries(
        ['count', 'checked', 'rawCount', 'pages', 'newWorks', 'notReturned', 'historyCount']
          .filter((k) => rank(s[k]) !== null)
          .map((k) => [k, s[k]])
      )
    });
  }
  const identity = {
    kind: ident(evidence.identity.source.split('#')[0]),
    sourceId: ident(evidence.identity.sourceId)
  };
  const summary = {
    uid: evidence.uid,
    libraryId: evidence.libraryId,
    seal: evidence.seal,
    identity,
    counts,
    sources,
    historyCoverage: {
      itemCount: Object.values(counts.history).reduce((a, b) => a + b, 0),
      summaryCount: summaryCounts.total + summaryCounts.folder + summaryCounts.batch,
      summaryCounts
    }
  };
  return { summary, rows, sourceOrders, historySummaries };
}
