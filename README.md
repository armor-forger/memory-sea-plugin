# 记忆之海 · memory-sea

DSH（DeepSeek Harness）的单机长期记忆插件：把会话沉淀成「实体—事件—时间」记忆网络，支持原文关键字检索、时间线召回与按需自动注入。

- 单机运行，数据落本地 SQLite
- **插件本身不调用 LLM**
- 除 DSH 自带 peer 包外无外部依赖（向量化可选）

## 四层记忆

| 层 | 内容 | 写入方式 |
|---|---|---|
| L1 | 原始事件流（session 事件） | 自动入库 |
| L2 | 干净对话（用户原话 + 模型可见回答）+ BM25 索引 | 自动入库 |
| L3 | 实体 / 事件 / 归一 三张表 | 模型用工具写 |
| L4 | 时间线（由 L3 派生） | 派生 |

## 工具（4 个）

| 工具 | 用途 |
|---|---|
| `memory_write` | 记一条 L3 事件：entities（涉及谁/什么）+ event（一句话）+ time（事情发生的时间） |
| `memory_recall` | 查 L3 事件：query 按意思搜，或 entity 拉某实体时间线 |
| `memory_search` | 查 L2 原文（BM25）；实体别名自动展开；排除当前会话 |
| `memory_merge` | 合并同一实体的多个叫法 |

## 关键机制

1. **实体提及自动召回** — 用户 query 点到已知实体时预检并注入相关记忆（`entity-mention`）
2. **注入显示别名** — 注入实体时带上别名（如 `某成员(person，别名:登记名/显示名)`），否则搜不到群聊里的显示名
3. **别名自动展开** — `memory_search` 内部把 query 里的实体名展开成所有叫法
4. **排除当前会话** — 避免检索到模型自己上一轮的回答
5. **折叠** — 同实体组事件 ≥ 阈值时提醒，模型可把过程折叠成里程碑（过程保留）
6. **向量化（可选）** — 配了 embedding 就启用语义去重 + 语义召回

## 会话首步便签（brief）

会话首步自动注入一条「最近活动」便签（标题 `【最近活动｜非当前事实，仅作参考】`），之后由 auto-recall 按需补：

```yaml
inject:
  brief:
    enabled: true      # 默认开
    days: 3            # 时间窗口（天）
    maxItems: 12       # 最多取多少条事件
    budgetChars: 2000  # 总字符预算（标题行始终保留）
```

- **每会话只注入一次**（该会话已注入过就不再贴）
- 每行 `- YYYY-MM-DD [实体名] 事件摘要`，末尾带 `<!-- fps:... -->` 标记 —— 后续自动召回按 fps 去重，同一件事不重复贴
- 无数据 / 出错时静默跳过，不影响注入链

## 远程共享接口（可选）

默认就是**单机版**。只有配了 `remote` 且 `enabled: true` 才连「记忆中心」（与插件同一套 26 表 schema 的 hub 服务）：

```yaml
remote:
  enabled: true
  url: 'http://<hub>:8799'   # 记忆中心地址
  apiKey: ''                 # 可选：中心鉴权（X-Api-Key）
  share: shared              # 写远程时的 access_scope
  timeoutMs: 1500
  pushOnWrite: true          # memory_write 成功后顺手推共享
  readShared: true           # memory_recall 时合并共享记忆
```

- **不配 / `enabled: false`** → 纯单机版（行为不变；不做回退判定）
- 配了：
  - `memory_write` → 本地写成功后，再推一条到中心（共享）→ 其他智能体可见
  - `memory_recall` → 本地结果 + 中心的共享记忆（其他智能体写入的）合并展示
  - `memory_search` → 本地原文 + 中心的共享原文合并展示（共享条目带 `[共享]` 标记，按 `l2_id` 去重）
  - `memory_merge` → 合并也同步到中心
  - **自动召回**也会并入共享记忆：query 点到「只在中心登记的实体」或命中历史意图时，注入块带共享条目（按 event_id / fps 去重）
- 中心配了 `HUB_TERMINALS`（终端登记）时，`remote.apiKey` 填该终端登记的 **token**（详见 [hub/README.md](hub/README.md)）
- 网络抖动：单次请求带超时；失败只记日志，**不影响本地结果**

### 记忆中心（hub）

仓库里的 `hub/hub.mjs` 就是「中心」——和插件**同一套核心代码**（同一份 `src/`、同一份 26 表 schema）。**从仓库根目录**运行（`hub/hub.mjs` 在 `hub/` 子目录、import `../src/`）：

```sh
HUB_PORT=8799 HUB_DATA_DIR=/path/to/hub-data node hub/hub.mjs
```

端点：`/event` 写 · `/recall` 读 · `/merge` 归一 · `/l2` L2 原文入库 · `/search` L2 原文检索 · `/export` 导出（给本地恢复用） · `/events` 调试 · `/health` · `/terminals` 终端列表（配 `HUB_TERMINALS` 时）

- **鉴权两种模式**（互斥，`HUB_TERMINALS` 优先）：终端登记 token（persona 强制为 token 的 persona）；或 `HUB_TOKEN`（空 = 不限）。`HUB_AUDIT` 开启请求审计（只记操作、不记原文）
- **MCP 入口**：`hub/mcp.mjs`（stdio JSON-RPC，4 工具 `memory_write` / `memory_recall` / `memory_search` / `memory_merge`，转发到中心端点）——给不支持插件的 MCP 客户端用
- **同一条记忆两边同 id**：插件写共享时带 `X-Persona`（= 本地 `identity.personaId`），中心用它作 owner → 与本地派生的 `event_id` 一致 → `memory_recall` 合并时**按 event_id 去重**（不会本地一条、共享一条）
- **本地库丢了**：本地空库 + 配了 remote → 启动时自动从中心 `/export` 拉回 L3（实体/事件/归一）→ 接着用（L1/L2 原话是本地证据面，不回流）
- 不配 / `enabled: false` → 单机版，行为完全不变
- 详细手册（终端注册 / MCP 配置 / L2 共享示例 / 部署小贴士）见 **[hub/README.md](hub/README.md)**

## 挂载

支持 DSH **0.2.2-rc.5 起** 与 **0.3.0-rc.2 起**（`engines.dsh`：`>=0.2.2-rc.5 <0.3.0 || >=0.3.0-rc.2 <0.4.0`）。

### DSH 0.3+

作为 bundle 安装（推荐）：

```sh
dsh plugin --profile <profile> add /path/to/memory-sea-plugin
```

或在 Plugins → Add plugin 里选择本目录。

装好后 `cordis.patch.yml` 里的行会自动挂载插件；要改配置（如 `dataDir`）就在 profile 的 `cordis.patch.yml` 里按 `id` 覆盖整段 `config`：

```yaml
- id: memory-sea
  config:
    storage: { backend: auto, dataDir: '/path/to/data' }
    identity: { mode: static, personaId: 'me', namespace: 'default' }
    inject: { mode: pre-step, autoRecall: on-demand, budgetChars: 800, maxItems: 4 }
    prompt: { enabled: true }
    turnReminder: { enabled: true, contextCharsThreshold: 2000, maxTurnsWithoutCommit: 3 }
    threadLine: { enabled: true, minEvents: 5, topN: 3, maxAgeDays: 3650 }
    # 可选：向量化
    embedding:
      url: 'http://127.0.0.1:8392/call'
      apiKey: '<your-key>'
      style: toolbox
      threshold: 0.70
```

### DSH 0.2.2-rc.5

在 profile 的 `cordis.patch.yml` 里直接挂载（`name` 写 `index.js` 的绝对路径）：

```yaml
- insert:
    - id: memory-sea
      name: '/path/to/memory-sea-plugin/index.js'
      config:
        storage: { backend: auto, dataDir: '/path/to/data' }
        identity: { mode: static, personaId: 'me', namespace: 'default' }
        inject: { mode: pre-step, autoRecall: on-demand, budgetChars: 800, maxItems: 4 }
        prompt: { enabled: true }
        turnReminder: { enabled: true, contextCharsThreshold: 2000, maxTurnsWithoutCommit: 3 }
        threadLine: { enabled: true, minEvents: 5, topN: 3, maxAgeDays: 3650 }
```

### peer 依赖

`@deepseek-ai/dsh-tools`、`@deepseek-ai/schemastery` 来自 DSH 安装。开发/自测时用 `scripts/link-dsh-peers.sh` 建软链：

```sh
DSH_GLOBAL_DIR=/path/to/dsh-global sh scripts/link-dsh-peers.sh
```

## 配置要点

| 配置 | 默认 | 说明 |
|---|---|---|
| `inject.mode` | `pre-step` | 注入时机；`off` 关闭注入，`tool-only` 仅注册工具 |
| `inject.autoRecall` | `on-demand` | 自动召回：`on-demand` / `always` / `off` |
| `inject.budgetChars` / `maxItems` | 800 / 4 | 单次注入预算 |
| `storage.dataDir` | — | SQLite 数据目录 |
| `identity.mode` / `personaId` | `static` / `default` | 身份与作用域 |
| `threadLine.minEvents` | 5 | 同实体组事件数达到该值触发折叠提醒 |

## 实测对比（无插件 vs V1.0）

同语料、同模型（qwen4-35b-a3b）、同流程下与「无插件」的对照数据见 **[COMPARISON.md](COMPARISON.md)**：

| | 无插件 | V1.0 |
|---|---:|---:|
| W2（112 天）总成本 | ¥1.59 | **¥0.64** |
| W2 准确率 | 47.5% | **97.5%** |
| W2 上下文峰值 | 233,595 | 101,415 |
| MIX（71 天）总成本 | ¥1.52 | **¥0.55** |
| MIX 准确率 | 85.4% | 85.4% |

## 测试

```sh
node tests/run-all.mjs
```

20 个测试文件逐文件串行执行；每个测试使用独立 dataDir。

## 数据库结构（空表）

`schema.sql` 是完整建表语句（26 张表 + 索引 + 触发器），**只有 DDL，没有任何数据**（无 INSERT、无示例行、无 .db 文件）。

| 层 | 表 |
|---|---|
| 元信息 / 身份 | schema_meta, persona, conversation, memory_meta, tombstone |
| L1 原始 | raw_message, raw_block, raw_message_entity |
| L1 会话锚点 | l1_watermark, l1_turn, l1_anchor |
| L2 干净对话 + 检索 | clean_slice, slice_member, l2_slice, l2_slice_member, l2_postings, l2_token_stat |
| **L3 三表** | entity / event / norm_mapping (+ entity_alias, event_entity, event_source_ref, event_fold, event_embedding, norm_mapping_member) |

运行时由 `src/store/schema.generated.mjs` 的同一份 DDL 建库（`schema.sql` 即由它导出）。

## 说明

- 不改 `src/store/schema.generated.mjs`（数据库结构，由生成脚本产出）
- 插件不调用 LLM；向量化是可选的本地 embedder 调用
- 仓库只含代码与数据库结构（空表）：不含任何会话数据、测试语料、人名

## License

MIT
