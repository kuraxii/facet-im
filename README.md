# facet-im

Facet 宿主插件：将 **13 个 IM 渠道**（完整对齐 `dsh-im`）接入 Facet，在聊天软件里直接驱动本地隐藏会话（侧栏不可见）。采用 Facet 声明式原生页面（`mode: "declarative"`），零独立前端代码，100% 融入 Facet 主题与组件体系。

## 安装与分发

本仓库仅保留源码，不提交构建产物 `dist/`。发布版本通过 GitHub Release 分发 `.tar.gz` 产物包：

- **Facet 插件中心直接安装**：粘贴 `https://github.com/kuraxii/facet-im`（或 `github:kuraxii/facet-im`），Facet 会自动拉取最新 Release 的 `facet-im-v*.tar.gz` 并解压激活，支持一键检查更新与原子回滚。
- **本地开发调试**：执行 `npm install && npm run build` 后，在 Facet 中选择本仓库目录直挂；改完代码重新 `npm run build` 并在详情页点「重新加载」即可热重载。
- **本地打包 Release 产物**：`npm run pack:release`（输出 `release/facet-im-v<version>.tar.gz`）。

## 支持渠道

| 渠道 | 接入方式 | 传输协议 |
| :--- | :--- | :--- |
| 微信 | 扫码授权 | iLink Bot 长轮询 |
| 飞书 | App ID + App Secret | 官方 SDK WebSocket 长连接 |
| 钉钉 | Client ID + Client Secret | `dingtalk-stream` 长连接 |
| 企业微信 | Bot ID + Secret | `@wecom/aibot-node-sdk` WebSocket |
| 企业微信应用 | Corp ID + Agent ID + 回调密钥 | 共享 HTTP 回调 + `cgi-bin` API |
| QQ | AppID + AppSecret | `@tencent-connect/qqbot-nodejs` WebSocket |
| Slack | Bot Token + App Token | Socket Mode (`ws`) + Web API |
| Telegram | Bot Token | Bot API 长轮询 |
| Discord | Bot Token | Gateway v10 (`ws`) + REST API |
| WhatsApp | 扫码授权 | `@whiskeysockets/baileys` 多设备协议 |
| Matrix | Homeserver + Access Token | Client-Server v3 `/sync` 长轮询 |
| iMessage | 本机监听（仅 macOS） | `chat.db` SQLite + AppleScript |
| 邮箱 | IMAP + SMTP 账号 | `imapflow` + `mailparser` + `nodemailer` |

## 会话指令

在任意已接入的聊天中发送：

- `/new`：开启新会话
- `/stop`：立即中止当前回合
- `/model <provider/id>`：切换当前会话模型
- `/thinking <level>`：切换思考档位
- `/cwd <path>`：切换工作目录
- `/status`：查看当前绑定状态
- `/help`：显示帮助

## 安全说明

- 所有敏感凭据（Token、Secret、密码、AESKey）均写入 Facet `ctx.secrets`（`.secrets/facet-im.json`，`0600`），不回传前端。
- WhatsApp 多设备凭据独立存放在 `<dataDir>/whatsapp/<botId>/`，移除机器人时自动清理。
- 所有 IM 会话均为 `hidden: true`，不污染主侧栏会话列表；可在插件卡片「会话」展开并一键在主栏打开查看。
