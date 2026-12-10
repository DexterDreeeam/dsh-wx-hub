# dsh-wx-hub

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的微信（iLink）多账号桥接插件。

一台机器上可以同时绑定多个 **微信账号**，每个微信号绑定一个 DSH 会话。微信里发任务、收结论、发图收文件、发 `/` 指令改配置或切会话，全部在这一个插件里完成。

## 特点

1. **多账号同时绑定** —— 一台机器可以同时绑定多个微信账号，每个账号独立绑定并控制自己的 DeepSeek 会话。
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

- **多账号**：一台机器同时绑定多个微信账号，每个账号独立控制自己的 DSH 会话。
- **目标式任务**：每条任务自动多轮推进到完成，只把最终结论发回微信，中途可 `/Stop` 中止。
- **媒体双向**：图片、视频、文件可以直接发给 DeepSeek，也可以让 DeepSeek 发回微信。
- **`/` 自然语言控制**：`/` 开头说一句话就能改配置或切会话，不用记固定指令。
- **提问不打断**：需要补充信息时，问题会发到微信并暂停任务，你的下一条消息继续执行。
- **多轮汇总**：单轮直接返回答案，多轮完成后在最终回复前标注 `✅ 已完成（共 N 轮）`。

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

