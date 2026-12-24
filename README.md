# magpie-voice-reply

为 [Magpie](https://github.com/yetone/magpie) 打造的原生语音播报插件：按桌面端 Agent 独立勾选启用，自动在已勾选软件窗口右下角贴合悬浮开关球，支持自由配置多厂商 TTS 模型（Fish Audio / OpenAI 兼容接口 / 自定义 HTTP）与内置免费 Edge-TTS 自动降级兜底。

## 功能亮点

- **原生 Magpie 页面**：直接在 Magpie 侧边栏「语音播报」或设置页管理所有配置、音色与开关。
- **按 Agent 独立控制**：支持 `Codex Desktop`、`Claude Desktop`、`DeepSeek Harness`、`Antigravity Desktop`、`PI-Desktop` 五个桌面端独立开关与专属音色。
- **插件托管式窗口悬浮球（Windows，无需开机自启）**：
  - 在插件中勾选的 Agent 窗口位于前台时，悬浮球自动贴合在该窗口右下角内侧（DPI 缩放感知、点击不抢输入框焦点、可拖拽记住边距）；
  - 未勾选的 Agent 窗口或其他应用不会显示悬浮球，也不会朗读；
  - **鼠标移到悬浮球上时，正上方平滑浮出「↻ 再次朗读」按钮**，随时重播当前窗口最近一条回复（静音或后台留档也能一键补听）；
  - 左键切换该窗口朗读/静音，双击立刻闭嘴，右键快速重播、切 TTS 模型或取消勾选；
  - 插件关闭或 Magpie 退出时悬浮球自动退出，无残留后台进程。
- **多 Agent 并发策略与后台辅助过滤**：
  - 默认 **「仅朗读当前前台窗口」**（多窗口并行不抢麦、后台窗口回复自动留档可点重播），也支持「排队依次朗读」和「新回复打断旧回复」；
  - 自动过滤重开软件时的标题生成、建议补全、纯 JSON 等后台辅助请求。
- **万能自定义 TTS + 免费兜底**：
  - **Fish Audio 原生**（默认锁 `s3-pro-free` \$0 免费模型，支持一键拉取你的自建/热门 `reference_id` 音色）；
  - **OpenAI TTS (`/audio/speech`)**、**OpenAI Chat Completions (`/chat/completions`，原生适配 MiMo-V2.5-TTS 与音频对话模型)**、**OpenAI Responses (`/responses`)**、**Anthropic Messages (`/messages`)**；
  - **自定义 HTTP 接口**（支持自定义 Header、JSON Body 模板及二进制/Base64/URL 音频返回）；
  - **内置免费 Edge-TTS**（无需 API Key，支持拉取完整微软音色列表及主通道失败自动降级）；
  - **便捷配置体验**：支持勾选「自动补全 `/v1`」（不重复带 `/v1`）与实时 URL 预览、手动点击「获取模型 / 获取音色」搜索点选、删除来源前二次确认弹窗。
- **Antigravity 双模无缝兼容**：
  - 未接入 Magpie 网关（官方直连）时，仅在勾选 `Antigravity Desktop` 后增量只读监听其原生 `transcript.jsonl`（不写入日志、不膨胀磁盘）；
  - 后续切由 Magpie 网关管理时自动通过短窗口去重无缝衔接，绝不重复朗读。

## 通过 GitHub 安装

在 Magpie 插件页面填入 `github:linxiazhixi/magpie-voice-reply`，或终端运行：

```powershell
magpie plugin add github:linxiazhixi/magpie-voice-reply
```

后续更新：

```powershell
magpie plugin update
```

## 运行要求（Windows）

- Magpie（内置 Bun 运行时）
- Python 3（用于悬浮球与 `edge-tts` 免费通道，依赖 `psutil` 与 `edge-tts>=7.3`）
- `ffplay`（FFmpeg，未安装时自动退回 PowerShell `MediaPlayer`）

## 数据持久化

所有自定义配置保存在 Magpie 数据目录下：`<magpie-data-dir>/voice-reply/config.json`。更新或重装插件不会丢失你的 Key、音色与开关配置。
