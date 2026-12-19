# 额度与上下文

给 DeepSeek Harness 的对话框加一只坐在上沿的鲸鱼娘。点击鲸鱼娘，打开仿「额度与上下文」布局的抽屉面板；长按鲸鱼娘并拖动时，后台已经就绪的透明桌宠窗口会立即接管指针并显示完整立绘，拖到桌面松手落定为可拖动、可换装的桌宠，拖回输入框附近自动吸附归位：

- **实时**：当前会话的上下文窗口、五类上下文构成、生成速率、缓存命中、累计 Token、按当前模型自动匹配的账户余额 / 配额、周剩余与安全节奏、续航预估、最近推理步骤。
- **历史**：近 14 周 Token 热力图（每天 / 每周 / 累计总量）、近 7 日模型消耗构成、近 7 日 Token 脉络与汇总。
- **桌宠**：内置 Claude、GPT、Gemini、DeepSeek 四套装扮，另为官方 DeepSeek 保留最初的鲸鱼娘原图；桌宠使用完整全身图，输入框和详细页按同一规则使用上半身图或原图。拖动使用页面打开时就在后台准备、停靠时隐藏的同一个原生透明窗口，因此长按拖出时立即显示完整立绘，没有加载提示，也不会先显示半身或局部；拖动超过约 6 DIP 后开始移动，拖回输入框附近自动归位。左键按下有果冻收缩，松开回弹。

## 余额来源

当前会话所选模型的提供方会决定面板显示的余额：

| 提供方 | 面板显示 |
| --- | --- |
| `openkodo` | OpenKodo 模型配额池（5 小时 / 每周 / 月度额度） |
| baseURL 为 `doro.lat` 的提供方（默认含 `gptdoro`、`dorogptastra`） | doro.lat 余额 |
| `deepseek-official` | DeepSeek 官方 API Key 余额 |
| `deepseek-account` | DeepSeek 账号钱包余额 |

无法识别余额来源的模型不显示余额卡片。doro.lat 余额复用本机的 `doro-balance/primary` 凭据记录；DeepSeek 官方余额读取 `DEEPSEEK_API_KEY`（或 DeepSeek 模型设置里的引用名）；DeepSeek 账号余额读取当前登录的 DeepSeek 账号。

## 桌面桌宠

在 Windows 桌面版 DSH 中：

1. 在输入框上方的鲸鱼娘上按住左键约 300ms 后移动（300ms 内松开仍算点击）。按住时后台已就绪的透明桌宠窗口立即接管指针，在当前指针位置显示当前装扮的完整全身立绘（约 150 DIP）；它在页面加载后就在后台启动并停在隐藏的停靠态，本次拖动不会启动程序，也没有加载提示。移动超过约 6 DIP 或离开输入框区域后进入拖动，松手前指针下方一直是完整立绘。
2. 松手后：如果指针在输入框鲸鱼娘附近约 18 DIP 内，桌宠会自动吸附归位并隐藏，输入框鲸鱼娘重新出现；否则在落点落定为桌面桌宠。桌面桌宠按当前模型显示对应装扮：

   | 提供方 / 模型关键字 | 立绘 |
   | --- | --- |
   | `deepseek-official`、`deepseek-account` | 最初的鲸鱼娘女仆装原图 |
   | `claude`、`anthropic` | Claude |
   | `gemini`、`google` | Gemini |
   | `gpt`、`openai`、`chatgpt`、`codex`、`doro` | GPT |
   | `deepseek`、`openkodo` | DeepSeek |
   | 其他或无法识别 | DeepSeek |

3. 输入框鲸鱼娘、详细页圆环大图和续航小图标都按上表选择：官方 DeepSeek 固定显示最初原图，其他提供方跟随当前装扮。
4. 左键按下桌宠立即收缩成更矮更宽，形成果冻感；按住移动期间保持收缩，松开后约 520ms 回弹恢复；短按则是按下收缩、松开回弹。左键按住移动仍可拖动桌宠；拖回输入框附近松手会自动吸附归位并隐藏。
5. 右键菜单可「跟随当前模型」「换装」「大小」（70% / 85% / 100% / 115% / 130% / 150%）或「回到输入框」。默认高度为 150 DIP，与参考猫娘约 146 DIP 的身体高度对齐。
6. 手动「换装」只影响当前这次桌宠；「回到输入框」、拖回输入框或重新拖动后恢复跟随当前模型。桌宠运行时切换模型，已打开的桌宠会自动换装。
7. 透明区域可点击穿透；只有角色不透明像素会接收鼠标。桌宠回到输入框后，输入框上方的鲸鱼娘自动回来。

桌宠由 Host 进程在页面加载后后台启动一个独立的 Windows WPF 透明窗口，停靠时隐藏；拖出时直接由这个已存在的窗口接管指针，所以不会在松手后才临时启动。Host 退出或插件卸载时桌宠窗口会一并关闭。交互状态机（停靠 / 按住 / 拖动 / 落定 / 桌面 / 归位）、拖出、吸附回位和透明穿透参考了 [antigravity-community-kit](https://github.com/yuhaojie217/antigravity-community-kit) 的桌宠实现。目前仅支持 Windows；其他平台仍可使用点击打开的余额 / 上下文面板。

## 安装

从 [Releases](https://github.com/superZZZ101/openkodo-cockpit/releases/latest) 下载 `.tgz` 插件包，然后在 DSH 里安装：

```powershell
dsh plugin --profile desktop add .\openkodo-cockpit-1.4.0.tgz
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
4. 面板自动按当前模型显示对应余额：OpenKodo 模型显示模型配额池，doro.lat 提供商模型显示 doro.lat 余额，DeepSeek 模型显示对应的 DeepSeek 余额。
5. 按住鲸鱼娘约 300ms 后拖出，桌宠窗口立即在原地显示完整立绘；放到桌面变为桌宠，拖回输入框附近会自动吸附归位，右键也可以换装、缩放或收回输入框。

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
| `balanceCacheMs` | `180000` | 余额接口缓存时间 |
| `balanceTimeoutMs` | `12000` | 余额接口单次请求超时 |
| `doroCredentialKey` | `doro-balance/primary` | doro.lat 凭据记录键 |
| `doroProviders` | `[gptdoro, dorogptastra]` | baseURL 自动识别之外还要按 doro.lat 处理的提供方 ID |
| `petEnabled` | `true` | 是否允许把鲸鱼娘拖出为 Windows 桌面桌宠 |
| `petHeight` | `150` | 桌宠 100% 时的窗口高度（DIP，100–560） |
| `petPowerShellPath` | 自动 | 可选：指定运行 WPF 桌宠的 Windows PowerShell 路径 |

## 限制

- 额度接口限流 60 次/分钟/账号，面板最多每 60 秒自动刷新一次，页面隐藏时跳过。
- 额度读取遇到瞬时断网或 5xx 会自动重试；Host 每 60 秒后台预热缓存，并把最近一次成功结果按 API Key 指纹保存在本机 `~/.dsh/storages/openkodo-cockpit/quota-cache.json`。断网或重启后仍会显示带「缓存数据」标记的上次额度，并在后台自动刷新。
- 历史只统计当前设备上的 DSH 会话，不包含其他设备、其他客户端或 OpenKodo 控制台中的其他 Key 用量。
- 历史为控制首次加载时间，只回放最多 `historyMaxSessions` 个会话（默认 48，活跃会话优先、其余按创建时间取最新），更早的会话不会进入热力图。
- 上下文构成为活跃会话的实时投影；部分非活跃会话的历史上下文只能回退到最近一次请求用量。
- 本插件不修改模型请求，不创建或吊销 API Key。
- 桌宠仅支持 Windows 桌面版；输入框拖出和右键菜单由本地 WPF 窗口承载，macOS / Linux 不会出现桌宠。
- 桌宠窗口使用 Windows PowerShell 5.1 + WPF，首次页面加载后在后台启动需要 1–2 秒；在窗口就绪前立刻长按拖动会等它就绪后再显示。如果系统禁用了本地脚本执行，可在 `petPowerShellPath` 指定 PowerShell 路径并确保允许执行。
