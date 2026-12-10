# dsh-wx-hub

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的微信（iLink）多账号桥接插件。

一台机器上可以同时挂最多 **8 个微信机器人**，每个微信号绑定一个 DSH 会话。微信里发任务、收结论、发图收文件、发 `/` 指令改配置或切会话，全部在这一个插件里完成。

## 特点

1. **多账号同时绑定** —— 一台机器最多挂 8 个微信账号，每个账号独立绑定并控制自己的 DeepSeek 会话。
2. **`/` 前缀自然语言控制** —— 直接说「/切换到那个 ack 的 session」，模型读懂意图后自己切会话，无需记忆固定指令。
3. **媒体双向收发** —— 图片、视频、文档都能发给 DeepSeek；DeepSeek 也能把生成的文件直接发回微信。
4. **连续多轮目标式任务** —— goal 模式自动续跑直到任务完成，不会因为中间某一轮返回而提前中止。

## 截图

### 微信里用自然语言切换会话

<p align="center"><img src="docs/wechat-switch.jpg" width="360" alt="在微信里 /切换到那个 ack 的 session" /></p>

### 微信里收发图片和文件

<p align="center"><img src="docs/wechat-media.jpg" width="360" alt="让 DeepSeek 生成图片并发回微信" /></p>

### DSH 设置页

<p align="center"><img src="docs/settings.png" width="720" alt="WeChat Hub 设置页：多账号、扫码登录、参数配置" /></p>

## 功能

### 消息通道

- **入站**：文本、图片、文件、视频、语音（微信自动转写文字）
- **出站**：文本、图片、视频、文件（AES 加密上传 CDN 后发送）
- **合并窗口**：连续文字 3 秒合并、图片 6 秒合并，可配置
- **Markdown 清洗**：按微信渲染子集过滤（保留粗体/链接/标题，去掉行内代码标记等）

### 任务流程（goal 模式）

每条微信任务自动续跑，直到模型调用 `wx_hub_finish_goal` 结束：

- 续跑消息使用独立的 source kind（不是 `user`），带 `<wx_hub_round round="N" max="M">` 格式
- 只统计工作轮；单轮直接返回该轮答案，多轮在最终消息前加 `✅ 已完成（共 N 轮）`
- 中间轮、确认轮的输出**一律不发微信**
- `/Stop` 或 `/停止` 立即中止；界面停止按钮同样生效
- `wx_hub_ask_question`：需要用户补充信息时，列出问题 → 发微信 → 任务中止，不再弹 GUI 选项卡

### `/` 指令

微信消息以 `/` 开头时：

| 消息 | 行为 |
|---|---|
| `/stop` `/停止` | 直接中止当前任务 |
| 其它 `/` 消息 | 进入受限模式：模型只能看到 `wx_config_set`、`wx_switch_session` 两个工具；提示词里附上全部置顶会话（标题/id/工作目录/最后活跃）与全部配置项（当前值/说明） |

DSH 界面里在绑定会话中输入 `/` 开头的消息同样按此规则处理。

### 工具可见性

| 工具 | 非绑定会话 | 绑定会话 · 普通任务 | 绑定会话 · `/` 轮 |
|---|---|---|---|
| `wx_send` | ❌ 不可见 | ✅ | ❌ |
| `wx_hub_finish_goal` | ❌ | ✅ | ❌ |
| `wx_hub_ask_question` | ❌ | ✅ | ❌ |
| `wx_config_set` | ❌ | ❌ | ✅ |
| `wx_switch_session` | ❌ | ❌ | ✅ |

- 通过 `tools.register(..., { when })` 条件注册 + `tools.restrict()` 双重控制；
- 绑定会话内禁用 DSH 内置 `ask_user_question`，避免弹出选项卡片；
- 绑定会话归档/删除后自动解绑（投递时检查 + 打开设置页时检查，无轮询）。

### 设置页

- 账号区：卡通头像、可编辑名称、会话下拉（仅置顶会话，未绑定显示红色「未选择」）、删除确认
- 配置区：8 个参数，控件左右对齐；`default_cwd` 用原生文件夹选择框；`sound_volume` 为滑条（拖动实时显示数值，松手才写入配置并试听）
- 提示音 5 种效果，感知音量曲线（0 静音、1 满幅）

## 安装

```bash
dsh plugin --profile <profile> add dsh-wx-hub
```

或在 DSH 的 **插件** 页面添加本仓库目录（bundle 安装）。

安装后打开 **设置 → WeChat Hub**，点击「＋ 添加微信」扫码登录。

## 参数

| key | 默认 | 说明 |
|---|---|---|
| `goal_max_rounds` | `16` | 最多自动工作轮数，到达后强制收尾 |
| `default_cwd` | `~` | 新任务的默认工作目录（文件夹选择器） |
| `max_outgoing_mb` | `20` | 单个发送文件上限 |
| `text_merge_window_sec` | `3` | 文字消息合并窗口（秒，可小数） |
| `image_merge_window_sec` | `6` | 图片/文件合并窗口（秒，可小数） |
| `sound_enabled` | `true` | 最后一条结束时播放提示音 |
| `sound_volume` | `0.75` | 提示音音量 0 ~ 1 |
| `sound_effect` | `ascending` | `chime` / `ding` / `double-ding` / `ascending` / `notification` |

## 工具

| 工具 | 说明 |
|---|---|
| `wx_send` | 向微信发送文本 / 文件（图片、视频、普通文件） |
| `wx_hub_finish_goal` | 结束当前任务并回传最终答案（无参数） |
| `wx_hub_ask_question` | 向用户提问：列问题、发微信、中止任务 |
| `wx_config_set` | 修改一个配置项（key + value） |
| `wx_switch_session` | 切换绑定会话（传完整 session id，用户看到的是会话名） |

## 状态文件

```
~/.dsh-wx-hub/users.json       已连接账号（token、绑定会话）
~/.dsh-wx-hub/overrides.json   设置页修改过的参数
~/.dsh-wx-hub/auth/            iLink 登录 token
~/.dsh-wx-hub/tempfile/        入站媒体暂存
~/.dsh-wx-hub/wx-hub.log       运行日志（保留 7 天）
```

## 已知限制

微信 iLink 通道本身限制：单窗口最多连发 10 条、24 小时互动窗口、无法发送原生语音气泡（音频按普通文件发送）。

## 开发

```bash
# 运行测试（mock iLink + mock DSH，不需要真实账号）
node test-goal.mjs
node test-goal-single.mjs
node test-ask.mjs
node test-media.mjs
node test-outbound-media.mjs
node test-slash.mjs
```

## 致谢 / Credits

本插件的微信 iLink 通道、Markdown 过滤与提问格式化参考并复用了 [**dsh-wechat**](https://www.npmjs.com/package/dsh-wechat)（MIT）的实现：

| 路径 | 来源 |
|---|---|
| `lib/weixin/`（api / auth / monitor / send / media / types） | iLink 协议、二维码登录、消息收发、媒体上传下载 |
| `lib/utils/`（audit / network / redact / secure-fs / teardown-probe） | 日志脱敏、网络重试、审计、安全文件写入 |
| `lib/vendor/qrcode.mjs` + `lib/qr.js` | 二维码 SVG 渲染 |
| `lib/adapter/markdown-filter.js` | 微信 Markdown 渲染子集过滤 |
| `lib/adapter/question-format.js` | 提问格式化（本插件实际使用自写的简洁格式） |
| `lib/dsh/`（sessions / messages / types） | DSH session / agent 访问层 |

在此基础上重写了：多账号管理（最多 8 个）、goal 任务流、`/` 指令路由、工具可见性控制（`when` 条件注册 + `tools.restrict`）、设置页与提示音。

相关实现说明可参阅 dsh-wechat 的 README 与 `dist/` 源码。

## License

MIT

