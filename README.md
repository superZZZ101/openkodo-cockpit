# 额度与上下文

给 DeepSeek Harness 的对话框加一只坐在上沿的鲸鱼娘。点击鲸鱼娘，打开仿「额度与上下文」布局的抽屉面板：

- **实时**：当前会话的上下文窗口、五类上下文构成、生成速率、缓存命中、累计 Token、OpenKodo 5 小时 / 每周 / 月度额度、周剩余与安全节奏、续航预估、最近推理步骤。
- **历史**：近 14 周 Token 热力图（每天 / 每周 / 累计总量）、近 7 日模型消耗构成、近 7 日 Token 脉络与汇总。

## 安装

从 [Releases](https://github.com/superZZZ101/openkodo-cockpit/releases/latest) 下载 `.tgz` 插件包，然后在 DSH 里安装：

```powershell
dsh plugin --profile desktop add .\openkodo-cockpit-1.0.0.tgz
```

也可以在 DSH 的插件安装入口直接填入该 `.tgz` 的下载链接。

## 数据来源

- 额度：`GET https://api.openkodo.dev/api/plugin/usage`，即 OpenKodo 控制台额度面板背后的只读插件额度接口。Host 使用 `OPENKODO_API_KEY` 调用，Key 不会发送到页面。
- 会话指标与近期步骤：DSH Session 日志、`contextPressure` / `contextBreakdown` / `tokenUsage` 投影以及 Token Meter。
- 历史：本机 DSH 会话日志的 `assistant/message` 用量事件，按本机日期汇总。

## 使用

1. 确认「设置 → 模型」里的 OpenKodo 提供商填了 API Key（引用名默认 `OPENKODO_API_KEY`）。
2. 在对话输入框上方点击鲸鱼娘。
3. 顶部可切换跟随当前会话或锁定某个最近会话，切换「实时 / 历史」，右上角刷新。
4. 「模型配额池」只在当前会话所选模型的提供方为 `openkodo` 时显示；切换到其他提供方后自动隐藏。

## 配置

`cordis.patch.yml` 中可改：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `origin` | `https://api.openkodo.dev` | OpenKodo API 根地址 |
| `usagePath` | `/api/plugin/usage` | 只读额度接口 |
| `apiKeyRef` | `OPENKODO_API_KEY` | 首选凭据引用名 |
| `apiKey` | 空 | 直接写入 Key（仅当凭据服务不可用时） |
| `requestTimeoutMs` | `9000` | 单次上游尝试的超时时间 |
| `requestDeadlineMs` | `20000` | 一次读取（含重试）的总时限 |
| `retryCount` | `3` | 瞬时网络 / 5xx 错误的最大尝试次数 |
| `quotaCacheMs` | `20000` | Host 额度缓存时间 |
| `backgroundRefreshMs` | `60000` | Host 后台预热间隔；设为 `0` 可关闭 |
| `historyCacheMs` | `60000` | 历史汇总缓存时间 |
| `historyMaxSessions` | `48` | 历史最多回放的本机会话数（活跃会话优先，其余取最新） |

## 限制

- 额度接口限流 60 次/分钟/账号，面板最多每 60 秒自动刷新一次，页面隐藏时跳过。
- 额度读取遇到瞬时断网或 5xx 会自动重试；Host 每 60 秒后台预热缓存，并把最近一次成功结果按 API Key 指纹保存在本机 `~/.dsh/storages/openkodo-cockpit/quota-cache.json`。断网或重启后仍会显示带「缓存数据」标记的上次额度，并在后台自动刷新。
- 历史只统计当前设备上的 DSH 会话，不包含其他设备、其他客户端或 OpenKodo 控制台中的其他 Key 用量。
- 历史为控制首次加载时间，只回放最多 `historyMaxSessions` 个会话（默认 48，活跃会话优先、其余按创建时间取最新），更早的会话不会进入热力图。
- 上下文构成为活跃会话的实时投影；部分非活跃会话的历史上下文只能回退到最近一次请求用量。
- 本插件不修改模型请求，不创建或吊销 API Key。
