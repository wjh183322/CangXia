# 一次性补回历史收藏实施计划

> **For agentic workers:** 使用 superpowers:subagent-driven-development 分任务实施和复核。每一步以隔离夹具验收。

**Goal:** 先交付只读的逐件差异报告。第一次真实比对到报告即结束；写入仅发生在日后的单独批准操作中。

**Architecture:** NAS 服务将一个已封存的旧来源与当前库的一致只读视图比对，输出到现有独立彩排报告区。Windows 负责分页查看报告。后续选择、快照、应用和二次核对通过单独入口衔接，查看报告没有写入副作用。

**Tech Stack:** Node.js、SQLite、现有 NAS 彩排 worker、Electron 与 React。

**Spec:** [一次性补回旧备份中的历史收藏](../specs/2026-11-30-legacy-collection-backfill-design.md)

## 全局约束与复核重点

每批只选旧 Windows 或旧 NAS 中的一份，核对 UID 与库身份，复用已经完成的服务版读取。分别统计作品 ID、来源归属、资源与旧历史事实。仅用文件名或旧“已下载”标记不足以证明文件可用。明确删除、未知位置、无法读取的目录、归档混入新文件、运行库在预览后发生变化都要有独立用例。演练使用合成资料。对真实资料执行首次预览时，唯一产物为独立报告。

## 阶段一　只读比较与报告（首个交付）

### 1．建立有出处的比较输入

- [x] 新增 `tests/server-edition/backfill-evidence.test.mjs`。构造同账号两个夹，其中一个有早先完整作业及较新 100 条样本，另一个只执行检查新增。断言前者选早先完整作业，后者标为证据不足。增加续读到末页、仅基线未实际读到、历史摘要缺逐件明细、错误账号和不可读媒体目录用例。
- [x] 运行 `node --test tests/server-edition/backfill-evidence.test.mjs` 确认缺失的入口，再在 `server/backfill-evidence.mjs` 实现 `collectEvidence({source, db, uid, sourceIds, signal})`。复用 `server/rehearsal-files.mjs` 的封存、一致副本及路径校验和 `server/legacy-rehearsal.mjs` 的旧格式解读；必要时提取只读转换函数。当前库使用同一只读事务或一致快照。逐来源连接 read_steps、read_batches、source_read_runs、source_read_items，核对起点、终止结果与作业身份，仅把 observed 非空项当作该轮确实观察到的作品。样本、命中旧记录提前结束、异常缩减及未完成作业分别留原因。输出证据时间、来源顺序、当前可见顺序、删除标记、文件与历史覆盖情况。
- [x] 重跑上述用例，验证读取前后旧库封存摘要及服务库逻辑指纹一致，提交本任务。

### 2．将差异转为可审阅条目

- [x] 新增 `tests/server-edition/backfill-preview.test.mjs`。断言 A/B/C 对 X/A/C 推荐在 A 与 C 间插入 B；当前库中 A 与 C 间已有 H、参照倒序、仅剩单侧参照或无共同作品时，该来源待定。同件在另一个夹单独计算。
- [x] 实现 `classifyBackfill(evidence)` 于 `server/backfill-preview.mjs`。输出稳定条目标识、可补入/待定/跳过/已有、理由、旧新归属、相邻作品、建议位置、原作状态证据、预期与实存资源、旧读取时间和出处。整件待定优先于局部归属建议；位置歧义只约束相应来源。
- [x] 用测试固定分流：5/8 张列出具体缺号；失效仅余封面、缩略图或配乐均整件待定；确证失效且可读归档中无媒体才跳过；不可读、校验失败、加密未识别或仅本轮缺席不能判死。相同资源身份与哈希去重，已存在作品的独有媒体、归属、历史及标签差异可展开，人工删除决定单列。Windows 旧日志保留能证明的逐件事实；NAS 只有摘要时按摘要展示。运行 `node --test tests/server-edition/backfill-preview.test.mjs` 验证并提交。

### 3．在客户端交付报告，停下供用户查看

- [x] 扩展 `server/rehearsal-service.mjs` 的既有鉴权 worker 与分页报告接口，新增只读操作 `backfill-preview`。请求只接收已登记来源名和来源范围，输出 reportId、封存清单摘要、目标库 UUID、证据作业、分类计数及分页条目。沿用现有 `serverRehearsal` IPC；在 `src/backup-ui.jsx` 的数据管理区接入预览，明细按需要拆到 `src/backfill-ui.jsx`。
- [x] 在 `tests/server-edition/backfill-report.test.mjs` 及 Windows 桌面夹具验证生成、翻页、查看原作品、关闭、重开、取消、重试与失去使用权。对比前后业务表、媒体目录及读取任务；确认选择初始为空、没有复制媒体、没有新增作业。报告展示每个来源的覆盖情况；一夹证据不足仍可看其余来源。
- [x] 在隔离库走完 Windows → NAS 正常入口，提交已验收的报告版本。**用户拿到真实报告后，停在这里。即使全部条目都被列为可补入，也不会自动继续。**

## 阶段二　用户选择后才允许补入与二读

### 4．验证选择、快照和可恢复写入

- [ ] 在 `tests/server-edition/backfill-apply.test.mjs` 先覆盖空选择、过期报告、错账号、媒体替换、空间不足、一次批准重试、复制完但登记前中断等情形。实现 `applyBackfill({reportId, selection, positions, approvalId}, session)` 于独立的 `server/backfill-apply.mjs`，通过同一彩排服务单独分派。写入前重验输入清单、目标库身份和受影响归属及删除版本，取得用户对本次写入和数据库快照的明确批准，制作并校验一致快照。
- [ ] 文件先隔离暂存并验格式、长度和哈希。按操作回执提交资源、作品及批准的归属和次序；恢复时复核暂存和已登记内容。旧历史与此次操作分别登记，跳过项不写业务历史。若需扩展 schema，沿用 `server/library.mjs` 的批准迁移路径。用正式媒体接口读回获准的样本，验证同件多来源只有一份媒体、已有手工标签及其主动清空仍生效。只撤回可证明属于该次操作且此后未修改的增量。运行上述用例并提交。

### 5．二次核对与验收

- [ ] 仅对实际写入成功的来源，复用 `server/read-jobs.mjs` 的从头读取与续读能力。核对报告分列实际返回、已更新平台标签、未再返回、需复核顺序和未完成来源。调整 `server/memberships.mjs` 时仅处理有历史补入证据的归属；参照丢失/倒序保留上次批准的位置证据并转复核。
- [ ] 在 `tests/server-edition/backfill-reread.test.mjs` 验证完整/部分/缺失平台标签响应、仅旧记录、手工标签及中断续读。运行全部 backfill 专项、已有迁移与读取回归和 Windows 桌面测试。验收以用户选中的项目、实际媒体可读性、各来源顺序及独立历史为准。
