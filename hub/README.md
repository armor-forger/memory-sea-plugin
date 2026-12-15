# 记忆中心（hub）手册

## 是什么

`hub/hub.mjs` 是一个 **HTTP 记忆中心服务**：与单机插件**同一套核心代码**（同一份 `src/`、同一份 26 表 schema，见根目录 `schema.sql`）。

- 定位：**单用户、多终端** —— 一份中心库，多台终端（DSH 插件 / MCP 客户端 / 脚本）用各自登记的 token 接入
- 纯 Node 内置模块，无 npm 依赖
- 中心与插件对同一条事件派生出**相同的 `event_id`**（owner persona 参与派生）→ 合并时可按 id 去重

## 启动

**从仓库根目录**运行（`hub/hub.mjs` 在 `hub/` 子目录里，import 的是 `../src/`，所以 cwd 必须是仓库根）：

```sh
HUB_PORT=8799 HUB_DATA_DIR=./hub-data node hub/hub.mjs
```

启动后打印 `memory-sea hub listening on :8799 data=... ns=... persona=...`（监听 `0.0.0.0`）。

## 环境变量

| 变量 | 必选 | 默认 | 说明 |
|---|---|---|---|
| `HUB_DATA_DIR` | 否 | `./data` | SQLite 数据目录（库文件为其中的 `memory-sea.db`） |
| `HUB_PORT` | 否 | `8799` | 监听端口 |
| `HUB_TOKEN` | 否 | 空 | 共享 token：非空时要求 `X-Api-Key` / `Bearer` 等于它；**空 = 不限**（旧模式） |
| `HUB_NAMESPACE` | 否 | `default` | 命名空间 |
| `HUB_PERSONA` | 否 | `hub` | 缺省 owner persona（请求未带 `X-Persona` 头时用） |
| `HUB_TERMINALS` | 否 | 空 | `terminals.json` 路径；**非空即切换为终端 token 鉴权，优先于 `HUB_TOKEN`**（两者互斥） |
| `HUB_AUDIT` | 否 | 空 | `audit.jsonl` 路径；非空时每个请求追加一条审计（只记操作，不记原文） |

## 端点

除 `/health` 外都走鉴权（见下节）。鉴权失败一律 `401 {ok:false,error:"unauthorized"}`。

| 方法 | 路径 | 作用 | 请求 → 响应 |
|---|---|---|---|
| GET | `/health` | 健康检查（免鉴权） | → `{ok, service, events}` |
| POST | `/event` | 写一条 L3 事件 | `{entities, event, time?, note?}` → `{ok, event_id, duplicate, entities}` |
| POST | `/recall` | 读 L3：`query` 按意思搜，或 `entity` 拉时间线 | `{query?｜entity?, limit?}` → `{ok, text, items, entities}` |
| POST | `/merge` | 合并同一实体的多个叫法 | `{names, canonical?, reason?}` → `{ok, mapping_id, canonical_entity_id, members}` |
| POST | `/l2` | L2 会话切片入库（幂等） | `{slices:[{text, role?, ts?, session_id?, access_scope?}]}` → `{ok, inserted}` |
| POST | `/search` | L2 词面检索 | `{query, limit?}` → `{ok, items}` |
| GET | `/export` | 导出 L3 相关表（本地空库 bootstrap 恢复用） | → `{ok, tables}` |
| GET | `/events` | 最近 50 条事件（调试） | → `{ok, events}` |
| GET | `/terminals` | 终端列表（**仅配置 `HUB_TERMINALS` 时注册**；token 脱敏） | → `{ok, terminals}` |

persona 规则：旧模式下取 `X-Persona` 头（缺省 `HUB_PERSONA`）；终端模式下**强制为 token 登记的 persona**（`X-Persona` 被覆盖）。

## 鉴权与终端

两种模式互斥，`HUB_TERMINALS` 优先：

1. **终端登记模式**（`HUB_TERMINALS` 非空）：`X-Api-Key` / `Bearer` → `verifyToken()` 校验；persona 强制为 token 的 persona；`GET /terminals` 返回脱敏列表
2. **共享 token 模式**：`HUB_TOKEN` 非空时要求 `X-Api-Key` / `Bearer` 等于它；**两者都空 = 不限**（仅限内网可信环境）

### 注册终端

`hub/terminals.mjs` 提供 `registerTerminal` / `verifyToken` / `revokeToken` / `listTerminals` / `appendAudit` / `readAudit` / `loadTerminals` / `saveTerminals`（纯文件存储，异常返回安全值、不抛）。

注册一个终端（**从仓库根目录**执行；token 随机生成，注意保密，不要写进文档或提交进仓库）：

```sh
node --input-type=module -e "import { registerTerminal } from './hub/terminals.mjs'; console.log(registerTerminal({ file: './hub-data/terminals.json', terminal_id: 'local', persona: 'me' }))"
```

返回 `{ ok, terminal_id, persona, token }`。把 token 配到终端侧：

- DSH 插件 → `remote.apiKey`（见根 README「远程共享接口」）
- MCP 客户端 → `HUB_TOKEN`（见下节）

### 查看与吊销

```sh
# 列表（token 只显示前 8 位 + ...）
node --input-type=module -e "import { listTerminals } from './hub/terminals.mjs'; console.log(listTerminals({ file: './hub-data/terminals.json' }))"

# 吊销（按 token 或 terminal_id 均可）
node --input-type=module -e "import { revokeToken } from './hub/terminals.mjs'; console.log(revokeToken({ file: './hub-data/terminals.json', token: 'local' }))"
```

### 审计（`HUB_AUDIT`）

非空时每个请求（成功/失败都记）追加一行到 `audit.jsonl`：

```json
{"ts":1734240000000,"terminal_id":"local","persona":"me","op":"POST /event","count":1}
```

只记操作元信息，**不记请求原文**；审计写入失败静默忽略，不影响响应。读取用 `readAudit({ auditFile, limit })`。

## MCP 接入（`hub/mcp.mjs`）

给不支持 DSH 插件的 MCP 客户端用：**MCP over stdio，JSON-RPC 2.0**（一行一条消息），协议版本 `2024-11-05`；支持 `initialize` / `tools/list` / `tools/call` / `ping`，通知（无 `id`）不响应；stdout 只输出 JSON-RPC 行，日志走 stderr。只用 Node 内置模块。

启动：

```sh
HUB_URL=http://127.0.0.1:8799 HUB_PERSONA=me node hub/mcp.mjs
```

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `HUB_URL` | `http://127.0.0.1:8799` | 中心地址 |
| `HUB_TOKEN` | 空 | 非空时每个请求带 `X-Api-Key`（终端模式下填终端 token） |
| `HUB_PERSONA` | `mcp` | 调用方 persona，带 `X-Persona` 头（终端模式下被 hub 强制为 token 的 persona） |

4 个工具全部转发到中心 HTTP 端点：

| 工具 | 转发 | 参数 |
|---|---|---|
| `memory_write` | `POST /event` | `entities`（必填）、`event`（必填）、`time?`、`note?` |
| `memory_recall` | `POST /recall` | `query?`、`entity?`、`limit?` |
| `memory_search` | `POST /search` | `query`（必填）、`limit?` |
| `memory_merge` | `POST /merge` | `names`（必填，≥2）、`canonical?`、`reason?` |

MCP 客户端配置示例（`cwd` 需为仓库根目录）：

```json
{
  "mcpServers": {
    "memory-sea": {
      "command": "node",
      "args": ["hub/mcp.mjs"],
      "cwd": "/path/to/memory-sea-plugin",
      "env": {
        "HUB_URL": "http://<hub>:8799",
        "HUB_TOKEN": "<终端token>",
        "HUB_PERSONA": "me"
      }
    }
  }
}
```

## L2 共享

插件侧会自动推送（见根 README「远程共享接口」）；也可以直接调中心：

```sh
# 入库（幂等：同载荷重复传不重复插）
curl -s -X POST http://<hub>:8799/l2 \
  -H 'Content-Type: application/json' -H 'X-Api-Key: <终端token>' \
  -d '{"slices":[{"text":"……","role":"user","session_id":"s1"}]}'
# → {"ok":true,"inserted":1}

# 词面检索
curl -s -X POST http://<hub>:8799/search \
  -H 'Content-Type: application/json' -H 'X-Api-Key: <终端token>' \
  -d '{"query":"关键词","limit":8}'
# → {"ok":true,"items":[{"l2_id":"l2_…","text":"…","role":"user","session_id":"s1","ts":…,"time":"YYYY-MM-DD"}]}
```

- `/l2` 幂等原理：`l2_id = 'l2_' + hash32(namespace|session_id|role|ts|text)`，配合 `INSERT OR IGNORE` 去重
- `role` 只接受 `user` / `assistant`（缺省 `user`）；`access_scope` 接受 `private` / `shared` / `public`（缺省 `shared`）
- `/search` 是词面 LIKE 检索：query 按空白拆词，得分 = 命中词数，按（得分 DESC, ts DESC）排序；`limit` 1–50，缺省 8
- 插件端也可按游标推送本地 L2（见 `src/sync.mjs`）

## 部署小贴士

- **数据目录**：`HUB_DATA_DIR`（缺省 `./data`），库文件是其中的 `memory-sea.db`；`terminals.json` / `audit.jsonl` 建议放同一目录
- **备份**：停掉 hub 后拷走 `memory-sea.db` 即可（终端登记与审计是独立小文件，一并拷更完整）
- **单进程**：SQLite 单写者，一个数据目录只跑一个 hub 进程
- **别把敏感文件提交进仓库**：`terminals.json`（含明文 token）、`audit.jsonl`、`*.db` 都不应进 git（当前 `.gitignore` 只忽略了 `data/`，用 `hub-data/` 之类目录时请自行加入忽略或放到仓库外）