# QQ 群聊总结

小号挂在 LuckyLilliaBot（OneBot 11）上，只读、不在群里发言。单个群攒满 `minMessages` 条，并且距上次总结已过 `intervalMinutes` 分钟，就把这一批（每批最多 `maxMessages` 条）交给你的接口总结，再由小号私聊发给主号。没攒够就继续等，攒够了立即推送。

## 目录

```
E:\QQBot
├── LuckyLillia\          LuckyLilliaBot Desktop v9.0.13
└── summarizer\
    ├── config.json       你的配置（从 config.example.json 复制）
    ├── start.cmd         启动总结程序
    ├── src\main.mjs
    ├── data\messages.db  消息与总结记录（SQLite）
    ├── summaries\        每天一个 Markdown 存档，以及每批的总结图（PNG）
    └── logs\             运行日志
```

## 一次性设置

1. 运行 `E:\QQBot\LuckyLillia\LuckyLillia.exe`，首次打开 WebUI 时设置登录密码。
2. 在「插件」页安装并启用「NTQQ 协议」，到 auth.luckylillia.com 获取 Auth Token，填到侧边栏「NTQQ 协议」页，登录小号。
3. 在「插件」页安装并启用「OneBot 11」，在侧边栏「OneBot 11」页添加一个正向 WebSocket：监听 `127.0.0.1`，端口 `3001`，消息格式选 array。如果设了 Token，要和 `config.json` 里的 `onebot.token` 一致。
4. 编辑 `config.json`，至少要填 `ownerQQ`、`llm.baseUrl`、`llm.model` 和 `llm.apiKey`（也可以改用环境变量 `SUMMARY_API_KEY`）。
5. 运行 `start.cmd --test-llm` 测试总结接口（只测模型，不需要 OneBot，也不推送），它会打印候选模型和实际用上的模型。通过后双击 `start.cmd` 正式运行。
6. 想先看真实效果，可以运行 `node src/main.mjs --preview`：它用库里还没总结的消息生成一次总结，图片存到 `summaries\preview.png`，不推送，也不改数据库。

出图要用 `rsvg-convert` 和中文字体。Debian/Ubuntu 上运行 `sudo apt-get install librsvg2-bin fonts-wqy-microhei`。缺少这两样时只发文字，不影响总结。

## 配置项

| 字段 | 说明 |
|---|---|
| `onebot.url` / `onebot.token` | OneBot 11 正向 WS 地址和 Token |
| `ownerQQ` | 接收总结的主号 |
| `groups` | 只总结这些群号，留空表示小号所在的全部群 |
| `excludeGroups` | 排除的群号 |
| `ignoreUsers` | 不记录这些 QQ 号的消息，默认忽略 Q群管家（2854196310）这类机器人。启动时会顺带删掉它们还没总结的消息 |
| `batch.minMessages` | 单群至少攒多少条才总结（默认 400） |
| `batch.maxMessages` | 每批最多多少条（默认 600）；积压更多时平均拆成几批 |
| `batch.intervalMinutes` | 两次总结的最短间隔（默认 45） |
| `highlight.roles` / `keywords` / `atAll` / `atMe` | 标记为重点的条件：群主和管理员、关键词、@全体成员、@小号 |
| `llm.baseUrl` | OpenAI 兼容接口根地址，程序自动拼上 `/chat/completions` |
| `llm.endpoint` | 完整请求地址，填了它就不用 `baseUrl` |
| `llm.model` | 模型名。可以填一个字符串，也可以填一个按优先级排列的列表，例如 `["nvidia/nemotron-3-ultra-550b-a55b:free", "google/gemma-4-31b-it:free", "openrouter/free"]`。前一个报错或返回空内容时自动换下一个；遇到 401/403（密钥问题）直接停止，不再往下试 |
| `llm.apiKey` / `llm.apiKeyEnv` | 接口密钥；`apiKey` 留空时读取 `apiKeyEnv` 指定的环境变量（默认 `SUMMARY_API_KEY`） |
| `llm.extraHeaders` | 额外的请求头 |
| `push.importantLines` | 推送里附带多少条重点原文（默认 10，填 0 关闭） |
| `push.image` / `push.savePng` | 是否先私聊发一张总结图，以及是否把图存到 `summaries\` |
| `render.command` / `width` / `font` | 把 SVG 转成 PNG 的命令（默认 `rsvg-convert`）、图片宽度和字体 |
| `storage.retentionDays` | 已总结的原始消息保留多少天 |

## 主号私聊小号的指令

- `/状态`：查看连接状态和各群待总结条数
- `/总结`：不等阈值，立即总结全部未总结的消息
- `/帮助`

## 说明

- 程序在群里不发任何消息，只给 `ownerQQ` 私聊。
- 总结失败时，消息会留在库里，按 2、4、8……分钟退避重试，最长 30 分钟。推送失败的总结会在重新连上后补发。
- 非官方协议有风控风险，小号可能被冻结或封号。
