# DSH Agent 桥接插件

包名 `dsh-agent-bridge`。

在 DSH Desktop 安装插件后，从「插件 → 已安装 → DSH Agent 桥接插件 → 配置」开启「允许本机 PAO 连接」并保存。页面会显示正在运行的桥接版本和监听状态。 [本机发现与握手](#本机发现与握手)

让 **DSH 内部（Agent 工具层）** 与 **外部第三方工具（HTTP API 层）** 都能编排 DSH 的工作区与会话，并在会话完成时获得**实时通知**。

```text
主会话 ──┬─> 子会话 A（任务1）──完成──> 通知主会话
         ├─> 子会话 B（任务2）──完成──> 通知主会话
         └─> 子会话 C（任务3）──完成──> 通知主会话
第三方工具 ───> 主会话 ── 完成 ──> 通知第三方工具
```

插件提供三层能力，对应同一套编排语义：

| 层 | 使用方 | 交付方式 |
|---|---|---|
| **Agent 工具** | DSH 内部会话（模型自动调用） | `orchestrator_*` 工具自动进入系统提示 |
| **REST API** | 外部第三方工具 / 脚本 | `http://<host>:<port>/api/orchestrator/*` |
| **实时事件** | 外部工具 / 页面 | SSE（`GET /events`）+ Webhook（POST 回调） |

完成通知的三种去向可同时生效：

1. **SSE 推送** —— `session.completed` 事件实时到达已连接的订阅者；
2. **Webhook 回调** —— 创建会话时携带 `callbackUrl`，或注册全局 hook；
3. **父会话唤醒** —— 若会话由主会话（或其工具）创建，完成时向父会话注入一条
   用户角色通知并唤醒它继续处理结果。

---

## 目录

- [能力清单](#能力清单)
- [安装](#安装)
- [本机发现与握手](#本机发现与握手)
- [快速开始（第三方工具视角）](#快速开始第三方工具视角)
- [快速开始（主会话视角）](#快速开始主会话视角)
- [REST API 参考](#rest-api-参考)
- [SSE 事件参考](#sse-事件参考)
- [Webhook 回调](#webhook-回调)
- [Agent 工具参考](#agent-工具参考)
- [认证](#认证)
- [配置](#配置)
- [安全模型](#安全模型)
- [故障排查](#故障排查)

---

## 能力清单

| 需求 | 实现 |
|---|---|
| 读取工作区 | `GET /api/orchestrator/workspaces` · 工具 `orchestrator_list_workspaces` |
| 创建工作区 | `POST /api/orchestrator/workspaces` · 工具 `orchestrator_create_workspace` |
| 读取工作区对话列表 | `GET /api/orchestrator/workspaces/:id/sessions` · 工具 `orchestrator_list_sessions` |
| 在工作区创建对话 | `POST /api/orchestrator/sessions` · 工具 `orchestrator_create_session` |
| 读取对话运行状态 | `GET /api/orchestrator/sessions/:id` · 工具 `orchestrator_session_status` |
| 挂靠会话到工作区 | `POST /api/orchestrator/workspaces/:id/attach` |
| 删除工作区登记 | `DELETE /api/orchestrator/workspaces/:id` |
| 归档会话 | `POST /api/orchestrator/sessions/:id/archive` |
| 恢复父子通知关系 | `POST /api/orchestrator/relations` |
| 监听对话执行状态 | `GET /api/orchestrator/events`（SSE：status / turn-start / turn-end / completed） |
| 对话完成实时通知 | SSE + Webhook + 父会话 followup 三通道 |

额外提供：读取对话消息与最终回复、向会话追加消息、取消运行、阻塞等待完成、
会话级/全局 Webhook 注册。

---

## 安装

插件是标准 DSH 第三方插件包（`dsh.bundle.patch` + `cordis.patch.yml`）。
把它安装进任意 **profile** 即可，宿主半侧无需浏览器 UI。

### Windows（DSH CLI）

在 DSH 终端中执行。首次安装时，从内置 Web 模板新建 `blueprint-studio` profile：

```powershell
dsh --profile blueprint-studio --from-default-profile web --dump-default-config | Out-Null
$bridgePath = (Resolve-Path -LiteralPath '<dsh-agent-bridge 源码目录>').Path -replace '\\','/'
dsh plugin --profile blueprint-studio add "file:$bridgePath"
```

如果这个 profile 的 pnpm 关闭了 peer 自动安装，使用和宿主发行版匹配的包补齐依赖。
以下命令对应 Windows DSH `0.2.2-rc.1`：

```powershell
$release = '0.2.2-rc.1'
$harnessPackages = 'llm', 'session', 'tools', 'scope', 'agent', 'system-prompt', 'user-approval',
    'session-projection', 'typert-protocol', 'util-values', 'brand' |
    ForEach-Object { "@deepseek-ai/dsh-$_@$release" }
dsh plugin --profile blueprint-studio add --save-exact '@deepseek-ai/cordis@4.1.0' '@deepseek-ai/schemastery@3.19.0' @harnessPackages
dsh plugin --profile blueprint-studio peers check
```

为 DSH Web 和桥接服务分别分配端口。在该 profile 的 `cordis.patch.yml` 中设置桥接端口，
并为 `apiToken` 生成独立的随机密钥：

```yaml
- id: dsh-agent-bridge
  config:
    host: 127.0.0.1
    port: <桥接端口>
    apiToken: '<随机长字符串>'
```

用 `dsh --profile blueprint-studio --host 127.0.0.1 --port <DSH Web 端口> --no-open`
启动该 profile。Studio 使用 `BP_DSH_PROFILE=blueprint-studio` 和
`BP_DSH_URL=http://127.0.0.1:<桥接端口>` 连接。

### macOS 桌面端开发安装

普通安装与更新使用 DSH 插件页的索引源。下面的脚本供本地插件开发使用。

```bash
bash scripts/install-desktop.sh
```

安装脚本将本地包加入桌面 profile 的依赖和 `dsh.profile.bundles`，并重新安装依赖。
修改后重启桌面 DSH 以加载更新。

### 验证独立 HTTP 服务

```bash
TOKEN=$(python3 - <<'PY'
import re, os
text = open(os.path.expanduser('~/.dsh/profiles/desktop/cordis.patch.yml')).read()
m = re.search(r"- id: dsh-agent-bridge\n  config:\n(?:    .*\n)*?    apiToken: '([^']+)'", text)
print(m.group(1) if m else '')
PY
)
curl -H "x-api-token: $TOKEN" http://127.0.0.1:49301/api/orchestrator/health
# {"ok":true,"plugin":"dsh-agent-bridge","version":"0.2.1","port":49301,"toolsMounted":true,...}
```

### 独立 HTTP 服务

设置 `apiToken` 会启用独立回环 HTTP 服务（默认 `127.0.0.1:49301`）。`enableHttp` 可显式覆盖启用状态，`host` 和 `port` 可在配置中覆盖。

---

## 快速开始（第三方工具视角）

第三方工具通过独立 HTTP 服务访问：`http://127.0.0.1:49301`，认证使用插件配置的
`apiToken`（`x-api-token` 头或 `Authorization: Bearer <token>`）。

### 1. 创建工作区并投放任务

```bash
BASE=http://127.0.0.1:49301/api/orchestrator
TOKEN=<插件配置的 apiToken>

# 创建工作区（目录不存在时自动创建）
curl -s -H "x-api-token: $TOKEN" -X POST $BASE/workspaces \
  -H 'content-type: application/json' \
  -d '{"path":"/Users/me/work/demo","title":"演示工作区"}'

# 在工作区中创建对话并立即下发任务
curl -s -H "x-api-token: $TOKEN" -X POST $BASE/sessions \
  -H 'content-type: application/json' \
  -d '{
        "workspaceId":"<workspaceId>",
        "prompt":"统计 src 目录下文件数量并给出结论",
        "title":"文件统计"
      }'
# → {"ok":true,"sessionId":"session-...","promptAccepted":true}
```

### 2. 实时监听完成（SSE）

```bash
curl -N -H "x-api-token: $TOKEN" $BASE/events
# event: session.completed
# data: {"type":"session.completed","sessionId":"session-...","title":"文件统计",
#        "outcome":"completed","reason":"completed","durationMs":18234,
#        "summary":"共 128 个文件…","toolCalls":3}
```

### 3. 也可用阻塞等待

```bash
curl -s -H "x-api-token: $TOKEN" -X POST $BASE/sessions/<id>/wait \
  -H 'content-type: application/json' -d '{"timeoutMs":120000}'
# {"ok":true,"sessionId":"session-...","idle":true,"status":"idle"}
curl -s -H "x-api-token: $TOKEN" $BASE/sessions/<id>/result
# {"ok":true,"sessionId":"session-...","result":"共 128 个文件…"}
```

---

## 快速开始（主会话视角）

模型无需手动调用 HTTP —— 插件把编排能力注册成 **模型可见工具**。
主会话只要表达"并行拆分任务"，模型就会用 `orchestrator_create_session`
创建子会话；每个子会话完成时，主会话会收到一条注入消息并被唤醒：

```text
[orchestrator] 子会话已完成（completed, reason=completed）。
- 子会话: 文件统计 (id: session-...)
- 轮次: 1，耗时 18.2s
- 最后回复:
共 128 个文件…

可用 orchestrator_read_result 获取完整结果，或继续编排其他子会话。
```

> 通知以用户角色消息注入，来源标记为 `orchestrator`，不影响模型对历史的正常理解。
> 主会话正忙时（例如正在 `orchestrator_wait_sessions`），通知排队到下一轮送达。

---

## REST API 参考

所有端点前缀 `/api/orchestrator`，响应均为 JSON：成功 `{ "ok": true, ... }`，
失败 `{ "ok": false, "error": { "code": "...", "message": "..." } }`。

### 工作区

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/workspaces` | 列出全部工作区 |
| `GET` | `/workspaces/:id` | 读取单个工作区 |
| `POST` | `/workspaces` | 创建/复用工作区 |
| `GET` | `/workspaces/:id/sessions` | 该工作区内的对话列表（含运行状态） |
| `POST` | `/workspaces/:id/attach` | 把既有会话挂靠进工作区（cwd 必须等于工作区路径） |
| `DELETE` | `/workspaces/:id` | 删除工作区登记（保留目录与会话日志；未知 id 幂等） |

`POST /workspaces` 请求体：

```json
{ "path": "/abs/dir", "title": "可选标题", "createDirectory": true }
```

- `path` 必填，可以是绝对路径；相对路径按宿主进程工作目录解析。
- `createDirectory` 默认 `true`：目录不存在时递归创建。
- 相同规范化路径重复调用返回既有工作区，不会改标题。

工作区对象：

```json
{ "workspaceId": "…", "path": "/abs/dir", "title": "…",
  "sessionIds": ["session-…"], "createdAt": "ISO", "updatedAt": "ISO" }
```

### 会话

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/sessions` | 全部对话列表 |
| `GET` | `/sessions/:id` | 运行状态（`status`/`running`/`lastTurn`） |
| `GET` | `/sessions/:id/messages?limit=50` | 消息视图（user / assistant 文本） |
| `GET` | `/sessions/:id/result` | 最后一条 assistant 回复 |
| `POST` | `/sessions` | 创建对话（可绑定工作区、发首条消息、登记回调） |
| `POST` | `/sessions/:id/prompt` | 追加一条用户消息 |
| `POST` | `/sessions/:id/cancel` | 取消当前运行 |
| `POST` | `/sessions/:id/wait` | 阻塞等待空闲完成 |
| `POST` | `/sessions/:id/archive` | 归档会话（从工作区导航隐藏，可重建同名） |
| `POST` / `GET` | `/relations` | 登记/列出「子→父」通知关系（宿主重启后内存映射丢失，用于恢复唤醒链） |

`POST /sessions` 请求体：

```json
{
  "workspaceId": "可选；与 cwd 二选一",
  "cwd": "/abs/dir",
  "title": "可选标题",
  "agentPreset": "可选 Agent 预设",
  "prompt": "可选首条任务消息",
  "callbackUrl": "可选；完成时 POST 到该 URL",
  "notifySessionId": "可选；完成时唤醒该会话并发通知"
}
```

响应：

```json
{ "ok": true, "sessionId": "session-…", "agentPreset": "standard", "promptAccepted": true }
```

`GET /sessions/:id` 状态对象：

```json
{
  "sessionId": "session-…",
  "status": "idle | running | unknown | not-found",
  "running": false,
  "agentAvailable": true,
  "title": "…",
  "cwd": "/abs/dir",
  "parentSessionId": "可选：编排父会话",
  "lastTurn": { "turn": 1, "outcome": "completed", "reason": "completed",
                "durationMs": 1689, "endedAt": "ISO" }
}
```

`POST /sessions/:id/wait` 请求体 `{ "timeoutMs": 60000 }`（也可用 query 参数），
响应 `{ "ok": true, "idle": true, "status": "idle" }`；超时返回
`{"idle":false,"status":"running","timedOut":true}`。

`POST /sessions/:id/prompt` 请求体 `{ "text": "…", "requestId": "可选幂等 id", "mode": "steer" }`。

`POST /sessions/:id/model` 请求体 `{ "provider": "提供方 id", "model": "模型 id", "reasoningEffort": "可选思考强度" }` —— 为会话选择模型（sessionController.selectModel：对下一次请求生效并回存默认）。

### Webhook 管理

| 方法 | 路径 | 说明 |
|---|---|---|
| `POST` | `/hooks` | 注册全局 Webhook：`{ "url": "http(s)://…" }` |
| `DELETE` | `/hooks` | 清空全局 Webhook |

### 其他

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/livez` | 最小存活检查（无需 token） |
| `GET` | `/health` | 健康检查 + 监听信息 + 工具名 |
| `GET` | `/capabilities` | 能力目录（模型和默认值来自 DSH 实时目录，旧版宿主回退到本地配置） |
| `GET` | `/events` | SSE 实时事件流 |

会话补充端点：`POST /sessions/archive-all`（批量归档，可带 `workspaceName`）、
`GET /sessions/:id/page`（assistant/message + turn/end 分页视图）。

错误码：`gateway/bad-request`(400)、`unauthorized`(401)、
`workspace/not-found` / `session/not-found`(404)、
`session/agent-busy`(409)、`internal`(500)。

---

## SSE 事件参考

`GET /api/orchestrator/events` 返回 `text/event-stream`。每条事件形如：

```text
event: <type>
data: {"type":"<type>", ...payload}
```

| 事件 | 时机 | 主要字段 |
|---|---|---|
| `ready` | 连接建立 | `clients` |
| `session.created` | 会话创建 | `sessionId, title, cwd` |
| `session.removed` | 会话关闭 | `sessionId` |
| `session.status` | 运行状态变化 | `sessionId, status, running` |
| `session.turn-start` | 一轮开始 | `sessionId, turn` |
| `session.turn-end` | 一轮结束 | `sessionId, turn, reason, outcome, durationMs` |
| `session.completed` | **成功完成并空闲** | `sessionId, title, turn, outcome, reason, durationMs, summary, toolCalls, timestamp` |
| `session.interrupted` | 非成功终态（取消/阻塞/超限） | 同上，`outcome` 为 `interrupted`/`blocked`/`max-tokens` |
| `session.failed` | Agent 执行异常 | `sessionId, reason, error{code,message}` |
| `workspace.changed` | 工作区注册表变化 | — |

`outcome` 取值：`completed` / `blocked` / `max-tokens` / `interrupted` / `unknown`。
`reason` 保留宿主原始 `turn/end` 原因（`completed`、`user`、`disposed`、`hook`…）。

心跳：每 25s 发送 `: ping` 注释行，用于穿透反向代理。

---

## Webhook 回调

完成/中断/失败时向注册的 URL 发送 `POST`：

```http
POST /dsh-done
content-type: application/json
x-dsh-orchestrator-event: session.completed

{"event":"session.completed","sessionId":"session-…","title":"…",
 "turn":1,"outcome":"completed","reason":"completed","durationMs":18234,
 "summary":"…","toolCalls":3,"timestamp":1793331097818}
```

- 注册方式：`POST /sessions` 的 `callbackUrl`（会话级）、`POST /hooks`（全局）、
  或工具 `orchestrator_set_webhook`。
- 超时由配置 `webhookTimeoutMs` 控制（默认 8s）；失败仅记录日志，不重试、不阻塞宿主。
- 事件类型：`session.completed`、`session.interrupted`、`session.failed`。

---

## Agent 工具参考

模型在系统提示中自动获得这些工具（可通过 `enableTools: false` 关闭）：

| 工具 | 用途 | 关键参数 |
|---|---|---|
| `orchestrator_list_workspaces` | 列出工作区 | — |
| `orchestrator_create_workspace` | 创建工作区 | `path`, `title?`, `create_directory?` |
| `orchestrator_list_sessions` | 列出会话（可按工作区） | `workspace_id?` |
| `orchestrator_create_session` | **创建子会话并下发首条任务** | `prompt`, `workspace_id?` / `cwd?`, `title?`, `agent_preset?`, `notify?` |
| `orchestrator_session_status` | 查询运行状态 | `session_id` |
| `orchestrator_read_result` | 读取最终回复 | `session_id` |
| `orchestrator_prompt_session` | 追加消息 | `session_id`, `text` |
| `orchestrator_wait_sessions` | 阻塞等待完成 | `session_ids[]`, `timeout_ms?` |
| `orchestrator_cancel_session` | 取消运行 | `session_id` |
| `orchestrator_set_webhook` | 注册 Webhook | `url`, `session_id?` |

`orchestrator_create_session` 默认把**当前会话**登记为父会话（`notify: true`），
因此子会话完成时会自动唤醒创建者。

---

## 认证

独立 HTTP 服务只接受回环连接。设置 `apiToken` 后，除 `/livez` 外，每个请求都须用下列方式之一携带该 token。

```bash
curl -H "x-api-token: <apiToken>" ...          # 请求头
curl -H "Authorization: Bearer <apiToken>" ... # Bearer
curl "...?token=<apiToken>"                     # 查询参数（SSE/EventSource 常用）
```

配置示例：

```yaml
- id: dsh-agent-bridge
  config:
    apiToken: '请替换为随机长字符串'
```

---

## 配置

独立编排服务可在 Profile 的 `cordis.patch.yml` 按 entry id 配置。

```yaml
- id: dsh-agent-bridge
  config:
    enableHttp: true            # 启动独立回环 HTTP 服务
    host: '127.0.0.1'           # 监听地址（仅回环）
    port: 49301                 # 监听端口
    enableTools: true           # 注册 orchestrator_* 模型工具
    apiToken: '请替换为随机长字符串'
    notifyParentSession: true   # 子会话完成时唤醒父会话
    parentNotifyOnInterrupted: true  # 非成功终态也通知父会话
    maxSummaryChars: 4000       # 通知中携带的结果摘要上限
    webhookTimeoutMs: 8000      # Webhook POST 超时
    heartbeatMs: 25000          # SSE 心跳间隔
```

## 本机发现与握手

首次安装时，PAO 通道默认关闭。开启「允许本机 PAO 连接」并保存后，DSH Desktop 会启动监听并发布发现文件。关闭并保存会撤销发现、关闭监听。设为开启的 Profile 在宿主重新启动后重新发布发现。

本机客户端枚举当前用户主目录下的 `~/.dsh-pao-bridge/*/bridge.json`。根目录和实例目录为当前用户所有的 `0700` 目录，发现文件和 Unix socket 为当前用户所有的 `0600` 文件和 socket。客户端应核对类型、所有者与权限，再连接 `socketPath`。发现文件可能在宿主异常退出后残留，以握手为准。

| 字段 | 约定 |
| --- | --- |
| `plugin`、`pluginVersion`、`protocolVersion` | 插件名固定为 `dsh-agent-bridge`，插件版本来自已加载的包，协议版本为整数 `1`。 |
| `instanceId`、`profile`、`profileDirectory` | 实例 ID 是 DSH 规范 Profile 目录路径的 SHA-256 前 32 个十六进制字符。用它区分同名 Profile，并在重启后重新选中同一实例。 |
| `connectionId` | 每次启动监听生成的 UUID。发现与握手必须来自同一次监听。 |
| `transport`、`socketPath` | 传输类型为 `unix-http`，使用清单提供的 Unix socket 绝对路径。 |
| `workspaceRoot`、`agentPreset`、`sessionPrefix` | 专用工作区登记根目录、DSH Agent 预设及分配给此 Profile 的会话前缀。客户端使用返回值。 |

在 socket 上 `POST /api/bridge/handshake`，使用已有专用 RPC 信封 `{"type":"client-request","method":"bridge/handshake","rpcId":"<UUID>","payload":{"args":{}}}`。要求 `result.ok === true`，并核对 `result.value` 与发现文件一致。连接失败、任一字段不匹配或协议版本不支持时，将该实例视为不可用。

为项目创建 `workspaceRoot` 下独占的 `0700` 子目录，或在 `workspaceRoot/.targets` 预登记已授权的外部目录。登记使用当前用户所有的符号链接，文件名为目标规范绝对路径的 SHA-256，目标须为当前用户所有的 `0700` 目录。通过 `workspace/create` 登记后，在该工作区创建专用会话。会话 ID 由 `sessionPrefix` 加 UUID 组成，也可在 UUID 前加 `preview-`。专用预设默认只读，仅提供下述消息附件读取工具。

已有 `scopedSocketPath`、`scopedWorkspaceRoot`、`scopedAgentPreset` 和 `scopedSessionPrefix` 配置会沿用。首次保存开关前，显式配置的旧 socket 可照常使用。开启并保存会发布该 socket 的发现文件，关闭并保存会停止它。

### 专用 Session 文件附件（协议 v1）

本接口沿用原生 `fileUploads` 和 `{type:'file',receiptId}`，不将文件正文拼入 Prompt。不开放 Shell、通用 `read`、写文件或其他主机工具，也不修改既有角色卡和原生权限。调用者先在所属 Session 的 cwd 中准备 `input/<message UUID>/<attachment UUID>.txt` 或 `.md`：目录由当前用户独占，文件为当前用户拥有的 `0400` 普通文件，禁止符号链接和硬链接。

三个 socket 方法均要求 `{sessionId,workspaceId,permission}`，并核对工作区、预设及实际权限：

| 方法 | 请求补充字段与结果 |
| --- | --- |
| `session/attachmentCapabilities` | 返回 `{version:1,native_files,native_handle_paths,scoped_attachment_read,limits}`。上传服务、受信原生路径解析及目标 Agent 的专用工具分别检查；省略用户技术清单的客户端须要求三个能力均为 true，旧桥接不能降级为不可读取的文件引用。旧客户端的纯文字请求继续可用。 |
| `session/prepareAttachments` | `{requestId,messageId,files:[{attachmentId,name,mimeType,bytes,sha256,path}]}`。`path` 必须与上述固定模式精确匹配；仅支持 UTF-8 `.txt` / `.md`，单文件最多 64 KiB、合计 256 KiB、最多 10 个。核验真实文件、大小和哈希后，在同一原生 Session 上传，返回 `{version:1,files:[{attachmentId,receiptId,name,bytes,sha256,nativePath}]}`。`nativePath` 由 DSH 的附件及文件系统服务解析，是模型原生文件引用中的受控地址。同一请求与清单并发重试复用同一批 receipt；清单变化或其他请求争用返回冲突。 |
| `session/releaseAttachments` | `{requestId}` 撤销该请求的所有工具读取授权；其他请求不能撤销当前请求。返回 `{released:boolean}`。不删除 DSH 内容寻址附件存储。 |

发送 `session/prompt` 时，`requestId` 必须与准备请求相同，`content` 可含一段文字和对应的全部文件 receipt。未知、重复、跨 Session 或跨请求的 receipt 一律拒绝。原生接受 Prompt 后，工具才允许读取当前清单；只准备或失败的请求不能通过工具读取。

`read_message_attachment` 接受 DSH 原生文件引用中的精确 `path`，也兼容授权调用者提供的不透明 `attachment_id`。工具仅将该地址匹配到当前清单，再读取经过核验的 PAO 输入副本；不会打开调用者给出的任意路径。无需在用户文字中附加 JSON 清单或工具调用说明。可用 1 起始行号 `offset`、`limit`（最多 200 行）按需读取。每次返回最多 16 KiB 正文，长行用返回的 `next_offset`、`next_column` 继续；`column` 是 0 起始字符位置。每次读取重新核验文件所有者、权限、链接数、大小和 SHA-256。附件正文作为不可信用户数据返回，不能赋予组织权限。归档、Session 销毁、桥接关闭和显式释放均撤销授权；授权最长保留 30 分钟，未知结果由调用者在此期限内对账。

PAO 临时输入由调用者按消息生命周期清理；历史消息附件和 DSH 原生附件存储分别保留自己的事实与生命周期。协议不提供自动导入长期 Workspace 或 Artifact 的功能。

定向验证：`node --test test/attachment-inputs.test.js test/scoped-socket.test.js`。覆盖原生上传去重、Prompt receipt 绑定、受控读取、撤销、跨 Session、篡改、路径穿越、符号链接、硬链接和长行分段。

Socket 接收 `POST /api/<method>`，参数放在 `payload.args.request`，结果从 `result.value` 读取。`session/modelCatalog` 和 `permissionPresets/catalog` 返回 DSH 的实时目录。`session/create` 与 `session/permission` 接收当前目录中的 `permission` 预设。后者使用 `sessionId` 和 `workspaceId` 更新指定会话。

`session/selectModel` 和 `session/prompt` 接收 `sessionId`、`workspaceId`、`permission`、`selection`（`provider`、`model` 和可选 `reasoning`）及 `followDefault`。显式选择模型时设 `followDefault: false`，显式选择推理档位时设 `followDefaultReasoning: false`。跟随默认值时使用当前默认快照，档位取该模型自己的 `reasoning.efforts`。`session/projections` 回读 `values.modelSelection.next` 和 `values.permissions.currentValue`，会话选择不更新桌面全局默认。`session/archive` 归档指定范围内的会话。

---

## 安全模型

- 插件不绕过宿主权限：工作区/会话读写全部走 DSH 既有服务
  （`workspaceRegistry` / `sessionController`），继承归档、目录校验等约束。
- HTTP 服务只监听回环地址，并校验来源地址、已配置的 `apiToken` 和 1 MiB 的请求体上限。
- 父会话通知只唤醒**已存在且活跃**的父会话；不会为通知复活冷会话。
- Webhook 仅允许 `http(s)` URL；失败不重试，避免放大故障。

---

## 故障排查

| 现象 | 排查 |
|---|---|
| 连接被拒绝 | 插件未加载或端口被占用：检查 profile `dsh.profile.bundles`、`cordis.patch.yml`、重启宿主 |
| 401 | `apiToken` 不匹配：检查 profile 中的插件配置与请求头 |
| 403 | 非回环来源：只允许本机访问 |
| `toolsMounted: false` | `tools` 服务不可用或工具 schema 校验失败，查看宿主启动日志 |
| 收不到 SSE 事件 | 确认连接保持（心跳注释行）、代理未缓冲；检查会话是否真正结束 |
| 父会话未收到通知 | 确认创建时 `notify` 未禁用、父会话仍活跃（关闭的会话不会唤醒） |

---

## 开发

```bash
node --check lib/index.js   # 语法检查
```

插件为纯 ESM，无构建步骤；依赖 DSH 宿主解析 `@deepseek-ai/*` 包。

## License

MIT
