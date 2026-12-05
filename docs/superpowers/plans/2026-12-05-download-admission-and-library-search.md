# 大批量下载与文字搜索 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 缩短全选确认到首件入队的等待，并让大资料库文字搜索期间保持 NAS 使用权。

**Architecture:** 批次使用短期服务端预览凭证和现有持久批次。搜索使用可取消的分段读取，以同一份匹配结果服务分页和选区。

**Tech Stack:** Node.js、SQLite、Electron、React、HTTPS、node:test。

**Spec:** `docs/superpowers/specs/2026-12-05-download-admission-and-library-search-design.md`（2026-12-05 用户已确认）。

## Global Constraints

保留 0.4.10 数据布局、旧批次、确认回执、原选择顺序及已有的权限和连接期限。只对普通下载的两种选择启用 A 方案。开发版本按改动端分别递增至 0.4.11。基准使用合成资料；发布另行授权。

## Review Focus

1. 预览之后，原先应跳过的作品变成需要下载，或筛选多出新的作品。
2. 有旧任务需要移除，但没有新作品需要下载。
3. 确认请求已提交，回包前掉线、换机或重启。
4. 正在组词、清空或改词时旧响应晚到，以及真正失去使用权。
5. 搜索结果包含只保留媒体的作品、作者别名、单个汉字或跨页项目，且下载预览同时运行。

## 任务一：复用普通下载预览

修改 `server/catalogue.mjs`、`server/downloads.mjs`、`server/download-batches.mjs`、`server/session.mjs`、`src/main.jsx`、`src/library-ui.jsx`。测试放在 `tests/server-edition/download-admission.test.mjs` 和现有 UI 测试。

- [ ] 先写失败用例：一批 100 件，90 件完整、5 件已有任务、5 件要入队；断言三类计数、仅 5 行待办、派发顺序和重复提交的回执。覆盖仅清理、全跳过、预览后完成、动作范围扩大、换机和旧批次。
- [ ] 预览响应添加可选 `previewId`。按实际选区顺序分段取得 ID、作品版本及两种操作各自的分类；NAS 按使用权保存短期快照。绑定账号、库、范围、排除项和动作。新客户端确认时传回标识和原选择；失效标识要求重新预览。0.4.10 客户端或服务端仍走原协议。
- [ ] 确认时对照版本，重算变化项。用原有事务提交批次、可执行待办及回执；在批次选择 JSON 的服务端字段中保存跳过、已在队列等固定计数，旧记录默认零。逐项保存需重新确认的原因；确认和派发之间若已自然完成，安全跳过。保留已授权的待移除旧任务并准确计数。
- [ ] Windows 展示各操作实际待下载数量，下载管理分别显示选中、跳过、已在队列、待入队、已入队和待确认。全跳过且无需清理时显示无需下载。
- [ ] 跑 `node --test tests/server-edition/download-admission.test.mjs` 与 `npm run test:ui`；以约四万项测旧版和新版从预览到首件入队的分段耗时、待办数，验收后独立提交。

## 任务二：大资料库文字搜索

修改 `src/main.jsx`、`src/server-catalogue-ui.jsx`、`server/catalogue.mjs`、`server/session.mjs`、`server/http.mjs`、`electron/server-client.mjs` 及相应 IPC。复用现有过滤与匹配规则。测试归入 `tests/server-edition/catalogue.test.mjs`、`tests/server-edition/session.test.mjs` 和 `tests/workspace-ui.mjs`。

- [ ] 先写失败用例：输入法组词只触发一次最终查询；连续改词、清空和切换来源后，旧结果与旧错误均不改写新页面。受控慢查询跨过 8 秒，查询期间能成功续期；主动释放使用权后，查询不能返回数据。
- [ ] 分离输入文字和已提交关键词，普通键入初设 200 毫秒合并窗口，输入法组合结束后提交。清空和切换范围即时生效。基于请求代次停止被取代的交互搜索；确认预览等独立请求拥有各自生命周期。
- [ ] NAS 逐段计算匹配 ID，每段在独立的受权只读事务内完成，段间交还事件循环并检查请求取消、资料库版本和使用权。用原有 SQL 匹配语义覆盖作者、正文、标题、作品 ID 和标签。按原有范围、排序取页，后续全选、定位、选项和预览复用一致的匹配范围，避免在最后一个同步查询里重扫全部文本。匹配结果仅用于同一资料库版本和有效使用权。
- [ ] 验收 41,521 条合成资料，包括冷搜索、连续输入、长耗时搜索、无匹配、翻页、同时预览下载、旧端兼容。记录响应时间、续期结果和匹配数，并与 0.4.10 的单次搜索结果比对。
- [ ] 运行目录、会话和 UI 用例并独立提交。两项集成后更新版本、锁文件和身份测试，运行完整服务版回归与 Windows/Linux 开发分支 CI。
