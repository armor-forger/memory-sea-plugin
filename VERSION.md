# 记忆之海 · 单机插件 V1.0

## 1.0.3 · 服务版配套（brief / L2 共享 / MCP / 终端鉴权）

- **会话首步 brief**：会话首步自动注入「最近活动」便签（标题 `【最近活动｜非当前事实，仅作参考】`）；配置 `inject.brief`（`enabled` / `days` / `maxItems` / `budgetChars`）；每会话只贴一次，末尾 `<!-- fps:... -->` 标记供自动召回去重
- **L2 原文共享**：hub `POST /l2` 幂等入库（`l2_id` 内容派生）+ `POST /search` 词面检索；`memory_search` 合并中心共享原文（`[共享]` 标记，按 `l2_id` 去重）
- **MCP 入口**：`hub/mcp.mjs`（stdio JSON-RPC 2.0，`initialize` / `tools/list` / `tools/call` / `ping`；4 工具 `memory_write` / `memory_recall` / `memory_search` / `memory_merge` 转发到中心 HTTP 端点，仅内置模块）
- **终端登记与鉴权**：`hub/terminals.mjs`（注册 / 校验 / 吊销 / 脱敏列表 / 审计，文件存储）；`HUB_TERMINALS` 终端 token 鉴权（persona 强制为 token 的 persona，优先于 `HUB_TOKEN`）+ `HUB_AUDIT` 请求审计（只记 `{ts, terminal_id, persona, op, count}`，不记原文）+ `GET /terminals`
- **hub 目录布局**：`hub/hub.mjs` 从仓库根运行（import `../src/`）；手册见 `hub/README.md`
- 测试：20 个测试文件（新增 brief / hub-auth / hub-l2 / mcp / terminals / remote-client / sync-l2）

## 1.0.2 · 远程共享接口（可选）

- 新增 `src/remote.mjs` + 配置段 `remote`：`enabled` + `url` 才启用；否则纯单机版（不做回退判定）
- `memory_write` 成功 → 顺手推共享（`POST /event`）；`memory_recall` → 合并中心共享记忆（`POST /recall`）；`memory_merge` → `POST /merge`
- 单次请求带超时；失败只记日志、不影响本地结果
- **同一条记忆两边同 id**：插件带 `X-Persona`（= 本地 `identity.personaId`），中心用它作 owner → `event_id` 与本地一致 → recall 合并按 event_id 去重
- **本地库丢了能拉回**：新增 `src/sync.mjs` + 中心 `GET /export` —— 本地空库 + 配了 remote → 启动时自动拉回 L3（实体/事件/归一）
- **自动召回并入共享记忆**：pre-step 时 query 点到「只在中心登记的实体」或命中历史意图 → 注入块带共享条目（按 event_id / fps 去重，同一件不重复贴）
- 新增 `hub/hub.mjs`：记忆中心（与插件同一套 `src/`、同一份 26 表 schema；`/event` `/recall` `/merge` `/export` `/events` `/health`）
- 实测（本机 DSH ↔ 远端 hub）：本机 recall 看到远端智能体写入的共享事件；本机 memory_write 写进中心、被其他智能体 recall 到；`enabled:false` 退回单机版（无共享块）；空库 bootstrap 拉回 L3（45 行）；同 id 去重（同一事件只出现一次）

## 1.0.1 · DSH 0.3 适配

- `engines.dsh` 扩为 `>=0.2.2-rc.5 <0.3.0 || >=0.3.0-rc.2 <0.4.0`
  （DSH 的版本校验里，0.3 的预发布版需要区间里同样带 0.3.0 的预发布标签才能匹配）
- 包名改为 `memory-sea-plugin`（与仓库同名）
- 新增 `locale/en.json`、`locale/zh.json`（0.3 插件管理器的标题/描述元数据）
- README 补充 0.3 的 bundle 安装方式（`dsh plugin --profile <p> add <dir>`）
- 已在 **DSH 0.3.0-rc.2** 实测通过：bundle 安装/加载、工具调用、L1/L2 入库、
  自动召回注入、systemPrompt 章节、memory_recall/memory_write

## 核心设计

四层记忆：

- L1 原始事件 → ingestor 自动入库
- L2 干净对话（用户说的话 + 模型可见回答）→ 自动入库 + BM25 索引
- L3 三表（实体 / 事件 / 归一）
- L4 时间线（由 L3 派生）

## 工具（4 个）

| 工具 | 用途 |
|---|---|
| memory_write | 记 L3 事件（entities + event + time，可附带备注/折叠） |
| memory_recall | 查 L3 事件（按意思搜 / 拉实体时间线） |
| memory_search | 查 L2 原文（含别名自动展开 + 排除当前会话） |
| memory_merge | 合并同一实体的多个叫法 |

## 关键机制

1. **实体提及自动召回** — query 点到已知实体就注入相关记忆（reason: entity-mention）
2. **注入显示别名** — `某成员(person，别名:登记名/显示名)`
3. **别名自动展开** — memory_search 内部把 query 里的实体名展开成所有叫法
4. **排除当前会话** — 避免检索到模型自己上一轮的回答
5. **折叠** — 同实体组事件 ≥5 时提醒，模型可 fold 成里程碑（过程保留）
6. **向量化**（可选）— 配了 embedding 就启用语义去重 + 召回
7. **远程共享**（可选）— 配了 `remote` 才连中心；不配 = 纯单机版

## 部署

```bash
# 1) DSH 0.3+：作为 bundle 安装
dsh plugin --profile <profile> add /path/to/memory-sea-plugin
#    或在 Plugins → Add plugin 里选本目录

# 2) DSH 0.2.2-rc.5：profile cordis.patch.yml 里按路径挂载（见 README）

# 3) 可选：启动记忆中心（与插件同一套核心）
HUB_PORT=8799 HUB_DATA_DIR=/path/to/hub-data node hub/hub.mjs
#    然后插件配置 remote: { enabled: true, url: 'http://<hub>:8799' }
```

## 文件清单

```
index.js                    插件入口
src/prompt.mjs              常驻提示（写入引导）
src/config.mjs              配置 schema（含 remote / inject.brief）
src/store/                  存储层 + schema.generated.mjs（数据库结构）
src/events/ingestor.mjs     L1/L2 自动入库
src/l3/index.mjs            L3 三表逻辑
src/recall/                 L3 检索 + 自动召回 policy + brief（首步便签）
src/tools/index.mjs         4 个工具（含远程共享钩子）
src/fold/                   折叠 / 线程检测 / 工具裁剪
src/embed.mjs               可选向量化
src/remote.mjs              远程共享客户端（可选）
src/sync.mjs                本地空库 bootstrap（从中心拉回 L3）
hub/hub.mjs                 记忆中心（HTTP 服务，同核心；从仓库根运行）
hub/l2.mjs                  L2 切片入库 + 词面检索（中心端）
hub/mcp.mjs                 MCP stdio 入口（4 工具转发中心）
hub/terminals.mjs           终端登记 / token / 审计
hub/README.md               记忆中心手册
tests/                      20 个测试文件
```

## 测试

```bash
node tests/run-all.mjs
```
