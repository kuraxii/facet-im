# IM 机器人（facet-im）

面向 [Facet](https://github.com/kuraxii/facet) 的独立宿主插件，首期支持 **微信（iLink Bot 扫码登录）** 与 **飞书（WebSocket 长连接）**。

所有机器人凭据仅通过 Facet 的 `ctx.secrets`（`0600`）存储在主机本地，绝不回传前端；每个对话自动绑定为 Facet 的隐藏归属会话（`hidden: true`），不污染主侧栏收件箱，也可在管理页随时点击「打开会话」切回桌面端查看完整对话与 Diff。

## 安装方式

- **Git 地址安装**：在 Facet 左侧栏打开 **插件 → 添加插件**，输入：
  ```text
  https://github.com/kuraxii/facet-im.git
  ```
- **本地开发直挂**：点击 **插件 → 添加插件 → 选择目录**，选择本仓库根目录即可。

## 微信接入

1. 在插件页左侧选择 **微信**；
2. 点击 **扫码接入机器人**，使用手机微信扫描二维码并在手机端确认授权；
3. 绑定成功后机器人自动上线（通过腾讯 iLink Bot API 长轮询收发消息）。

> 说明：你的微信账号需已获得“微信机器人 / 插件”灰度入口（可在手机微信「我 → 设置 → 插件」查看）。

## 飞书接入

1. 前往 [飞书开放平台](https://open.feishu.cn/app) 创建「企业自建应用」，开启 **机器人** 能力；
2. 在「权限管理」中开通消息收发权限（至少包括 `im:message`、`im:message:send_as_bot`、`im:message.p2p_msg:readonly`、`im:message.group_at_msg:readonly`）；
3. 在「事件与回调」中选择 **使用长连接接收事件**（无需公网域名），订阅事件 `im.message.receive_v1`；
4. 发布应用版本后，在插件页左侧选择 **飞书 → 添加飞书机器人**，填入 App ID 与 App Secret 即可自动建立 WebSocket 长连接。

## 聊天内置指令

| 指令 | 作用 |
| :--- | :--- |
| `/new` | 新建一个隐藏会话并重新绑定当前聊天 |
| `/stop` | 中止当前正在执行的 Agent 回合 |
| `/model` | 查看当前模型与主机可用模型 |
| `/model <关键词>` | 按提供方或模型 ID 关键词切换当前会话模型 |
| `/thinking <档位>` | 切换思考档位（`off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`） |
| `/cwd <绝对路径>` | 切换本机器人后续新建会话的默认工作目录 |
| `/status` | 查看当前机器人、会话与配置状态 |
| `/help` | 显示全部指令说明 |

## 本地开发

```bash
npm install
npm run typecheck
npm run test
npm run build
```

仓库已包含打包产物 `dist/server.mjs` 与 `dist/ui/`，提交改动前请先执行 `npm run build` 更新产物。
