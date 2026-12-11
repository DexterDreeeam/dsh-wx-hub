# dsh-wx-hub

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的微信（iLink）多账号桥接插件。

一台机器上可以同时绑定多个 **微信账号**，每个微信号绑定一个 DSH 会话。微信里发任务、收结论、发图收文件、发 `/` 指令改配置或切会话，全部在这一个插件里完成。

## 特点

1. **多账号同时绑定** —— 每个账号指定一个 DeepSeek 会话；多个账号可绑定同一会话，共享它的最终回复。
2. **`/` 前缀自然语言控制** —— 直接说「/切换到那个 ack 的 session」，模型读懂意图后自己切会话，无需记忆固定指令。
3. **媒体双向收发** —— 图片、视频、文档都能发给 DeepSeek；DeepSeek 也能把生成的文件直接发回微信。
4. **连续多轮目标式任务** —— goal 模式自动续跑直到任务完成，不会因为中间某一轮返回而提前中止。

## 截图

### DSH 设置页

<p align="center"><img src="docs/settings.png" width="720" alt="WeChat Hub 设置页：多账号绑定、扫码登录、参数配置" /></p>

### 微信里用自然语言切换会话

<p align="center"><img src="docs/wechat-switch.jpg" width="360" alt="在微信里 /切换到那个 ack 的 session" /></p>

### 微信里收发图片和文件

<p align="center"><img src="docs/wechat-media.jpg" width="360" alt="让 DeepSeek 生成图片并发回微信" /></p>

## 功能

- **多账号**：无论任务来自 DSH 还是微信，只有绑定微信账号的会话启用 wx-hub，最终结果发给该会话当前绑定的全部微信账号。`wx_send` 显式指定的收件人也必须绑定当前会话。
- **目标式任务**：第一轮是工作轮。下一轮先确认是否完成：调用 `wx_hub_finish_goal` 时该确认轮不计数，否则继续工作并计为下一轮。达到 `goal_max_rounds` 时直接收尾，不再开启一个可能继续工作的确认轮。`/Stop` 也能取消合并窗口中尚未交给 DSH 的消息。
- **媒体双向**：图片、视频、文件可以直接发给 DeepSeek，也可以让 DeepSeek 发回微信。
- **`/` 自然语言控制**：`/` 开头说一句话就能改配置或切会话，不用记固定指令。
- **提问不打断**：需要补充信息时，问题会发到微信并暂停任务，你的下一条消息继续执行。
- **多轮汇总**：只有一个工作轮时直接回复该轮答案；多个工作轮时另开一个不计数的汇总轮，最终回复前标注 `✅ 已完成（共 N 轮）`。
- **连接恢复**：连接超时会尝试重建；重新扫码更新原账号的凭据，保留其会话绑定。

## 安装

```bash
dsh plugin --profile <profile> add dsh-wx-hub
```

或在 DSH 的 **插件** 页面添加本仓库目录（bundle 安装）。

安装后打开 **设置 → WeChat Hub**，点击「＋ 添加微信」扫码登录。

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

