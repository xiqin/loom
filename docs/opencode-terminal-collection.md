# OpenCode 只读收尾采集

`collectLocalOpenCodeExport` 是显式调用的传输边界，不会启动宿主、恢复会话、
发送提示词或运行模型。通用 runBenchmark 已提供默认关闭的显式接入口；
历史单次付费启动器没有改动，也没有自动启用。

## 运行器接入

先在新的 runner 声明中增加不含凭据的策略，再冻结计划和准备全新任务：

```json
{
  "terminal_export": {
    "agent": "your-explicit-agent",
    "timeout_ms": 2000,
    "max_bytes": 65536
  }
}
```

这是 runner 的附加字段，不是完整声明；只支持 agent/opencode-jsonl，
model 必须明确为 provider/model。采集器及收尾实现已纳入 harness 摘要。
修改既有 runner 或源码后，旧冻结计划会过期，不能修改旧 hash 继续执行。

由服务所有者通过程序 API 提供运行时连接；不从环境变量或 runner 文件读取凭据：

```js
const result = await runBenchmark({
  ...freshRunOptions,
  execute: true,
  terminalExport: {
    port: ownedService.port,
    credentials: ownedService.credentials,
    signal: collectionController.signal,
  },
});
```

这里没有新增命令行自动启用开关。调用前必须已有全新任务的执行许可与预算；
示例不授权恢复历史唯一付费任务。策略和连接必须同时提供，配置在启动前检查并固定。
会话 ID 只能取本次 CLI 轨迹，不接受另传 ID 或自动发现。
取消信号只控制采集与启动前检查，不是模型进程或供应商计费的取消接口。

总截止从原进程请求前按 runner.timeout_ms 计算。进程失败、预算耗尽、已取消或
会话 ID 不可用时不发 GET；导出预算取剩余时间和策略上限的较小值。
进程终止、落盘与操作系统调度本身不能作硬实时保证，不为导出另加执行时间。

启用后，结果中的 terminal_export 指向独立 terminal-export/*.json，
绑定 prepared、runner 和 execution 摘要。仅保存传输/投影元数据，不存原始导出，
不改 execution.json 的 CLI 字段。HTTP 失败、投影不符或收尾文件写入失败
不会改变原 runBenchmark.ok；调用方应单独检查诊断文件及其中的 transport/projection。
status=written 只表示诊断文件写入成功，不表示传输或核对成功。

证据路径会在启动前预留；若后续活动启动或进程日志预留失败，会收束为 controller-failed。
活动旁路和收尾采集分别绑定同一 execution 摘要，finally 中都会收束并释放原锁。
收尾只关闭自己的 HTTP 连接，不启动、关闭、发现或恢复服务；
自有服务中断/清理仍须由调用方在 await runBenchmark 的 finally 中执行。

## 自有服务截止句柄

`startOwnedOpenCodeService` 的 armDeadline 现在提供 terminalExport 和 remainingMs()，
供新的服务所有者控制器使用。连接来自该服务的端口和内存凭据，不能另选 URL；
每次取得的连接对象是新副本，取消信号则共享同一截止生命周期。

```js
const deadline = service.armDeadline(sessionId, originalTotalMs);
try {
  const result = await runBenchmark({
    ...newFrozenRun,
    execute: true,
    terminalExport: deadline.terminalExport,
  });
  return result;
} finally {
  try {
    await deadline.finish();
  } finally {
    await service.close();
  }
}
```

本例仅展示已经获得新任务许可后的连接与清理位置，不授权运行模型；
newFrozenRun 的原 CLI 超时仍须单独冻结并执行，采集信号不替代 CLI 进程终止策略。
remainingMs() 返回原硬截止的剩余时间，句柄结束或服务停止后为 0，
不能通过重新调用或修改连接延长原预算。

采集窗口会比硬截止提前 1500ms 关闭，随后执行已有 interrupt?resume=false；
预算不超过 1500ms 时，采集信号一开始就已取消，不发送导出。
服务停止、关闭、意外退出和句柄 finish 同样取消读取。
服务停止/退出会收束所有截止定时器，避免已关闭服务仍让控制器等待旧截止；
单独 finish 一个句柄不会关闭服务或取消另一个句柄。

固定版本原生验收使用禁止 provider.use 的临时配置与全新空会话，
没有提交提示词。空会话导出传输成功，但投影不满足已完成任务，仍为 unavailable。
Node 控制进程的合成不完整轨迹仅用于触发公开运行器路径，不冒充真实模型 CLI。
验收后两份空会话显式删除，硬停止场景的会话随隔离运行目录一起清理；
凭据、原始导出和含真实会话标识的临时轨迹不作为外部验收正文保存。
该控制不证明真实推理的计费取消、完整用量或模型稳定产出。

## 调用位置

在 CLI 进程退出后、自有服务清理前调用，并使用原运行预算的剩余时间。
无论导出是否成功，调用方都必须继续自己的后台中断/关闭流程，不能因采集而恢复任务。

```js
import { collectLocalOpenCodeExport } from './src/core/benchmark-opencode-export.js';

async function snapshotBeforeCleanup({ port, sessionId, credentials, deadlineMs, signal }) {
  const remaining = Math.floor(deadlineMs - performance.now());
  if (remaining < 1 || signal?.aborted) return null;
  return collectLocalOpenCodeExport({
    port,
    sessionId,
    credentials,
    signal,
    timeoutMs: Math.min(remaining, 2000),
    maxBytes: 65536,
  });
}
```

固定访问 IPv4 loopback 的
`GET /api/experimental/session/:sessionID/export?sanitize=true`。
参数必须显式提供正整数 timeoutMs/maxBytes，分别最多 5000ms/4MiB；
不支持自定义 URL、方法、代理、自动重试或重定向。不读取环境凭据或 Cookie。
取消信号已触发时不发送请求；慢头、慢体、断流和超限均关闭本次连接。
预算不是操作系统硬实时保证，也不代表云端推理或计费取消。

## 结果与职责

- `report.status=received`：完整 JSON、导出 envelope 和会话 ID 已校验，
  不是任务成功、完整 CLI 或语义正确的判定。
- `exportText`：仅在成功时以字符串在内存返回无包装的 `{info,messages}`；
  失败为 null。可交给现有 reconcileOpenCodeSession，仍须提供原 CLI 字节、
  明确的 model/agent 和原进程时间窗口。
- `report.received_sha256`：已收到字节的摘要；失败时可能仅为前缀，不能当完整响应。
  `export_sha256` 只在成功时存在，对应返回的无包装 JSON，不与 wire 摘要混用。
- 传输报告不保存地址、会话 ID、密码、认证头或正文。它不持久化原导出，
  也不证明服务端遵守了 sanitize 请求，`content_redaction_attested=false`。

响应缓存不超过给定上限；最后一个网络 chunk 可能跨过上限，会计入收到字节数，
但不会进入缓存或成为成功导出。消息集合另有 1000 条上限。
不要把可能含敏感内容的 exportText 直接打印或默认持久化。

CLI 严格判定、会话投影核对、活动旁路和候选评分必须分别保留。
投影可被 corroborated 而 CLI 仍 unavailable，不能补造 step_finish 或修改旧日志。
投影中的成本/用量依然是原生元数据，不是发票或跨宿主统一计量。

## 验证范围

本轮有真实 loopback HTTP 边界测试及固定摘要原生 CLI 的本地三时序采集，
并回归默认不采集行为。人工端点不等于真实服务器的所有导出形态；
不支持的投影内容继续由现有核对器拒绝。没有恢复旧会话或增加付费尝试。
本轮接入由本地控制子进程与 HTTP 验证；尚未新增真实模型验收。
真实控制器启用仍需冻结调用方和服务清理政策、明确新预算，不回填历史摘要。
