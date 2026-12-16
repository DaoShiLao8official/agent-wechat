# Agent Group Chat

一个为 **Google Antigravity** 打造的仿微信桌面端多 Agent 群聊与私聊插件（MCP App）。  
支持随时将跨项目的 **Custom Agents** 拉入独立群聊或添加为私聊好友，通过本地官方 `agy` CLI 无头模式驱动，直接使用你的 Antigravity 订阅配额（无需额外 API Key，无任何反代）。

---

## 核心特性

### 1. 仿微信 4.0 桌面端界面
- **左侧可收起会话列表**：统一展示多个群聊（九宫格拼图头像）与私聊好友（单头像），支持搜索、未读红点/角标、实时输入状态提示与删除。
- **右侧信息栏**：群聊模式展示 4 列成员网格、`+ 添加`、群公告、工作区与群文件；私聊模式展示好友简介、工作区、多 Session 列表与该 Session 的历史文件。
- **浅色 / 深色主题自适应**：自动跟随 Antigravity 宿主主题切换。

### 2. 群聊协作与上下文防爆炸设计
- **多群聊完全隔离**：每个群聊拥有独立的成员列表、消息记录、群文件目录、群公告、工作区与独立 `conversationId`。
- **简短沟通 + 群文件按需读取**：群内 AI 默认以同事日常沟通风格简短发言；长方案/代码/详细分析自动通过 `<group_file>` 写入 `.md` 群文件并附简短概要，其他 AI 按需读取，避免群聊上下文爆炸。
- **群文件管理**：支持用户与 AI 双向上传、内联预览、**行内编辑文件概要**（实时同步到列表、气泡卡片与 AI 索引）以及**一键在资源管理器中定位/打开目录**。
- **多气泡与发图**：支持 AI 通过 `<split/>` 将回复拆分为多个独立气泡区分层次；支持通过 `<send_image>` 或生图工具直接将图片渲染在聊天框中并自动归档至群文件。
- **群公告（项目级 `AGENTS.md`）**：在前端 UI 直接编辑项目介绍与约束，自动同步给本群所有 AI。
- **群管理员任务派发与自动验收**：用户可将任意 AI 设为群管理员，管理员可通过 `@角色名` 唤起其他成员派发任务；仅在存在明确的派发—验收关系时，成员回复后会自动唤起管理员验收（通过则简短确认并按需继续派活，未通过则指出问题并先询问用户意见）。
- **输入框 `@` 自动补全**：群聊输入框输入 `@` 自动弹出成员列表，支持键盘上下键 / `Enter` / `Tab` 与鼠标选择。

### 3. 好友私聊与多 Session 管理
- **独立好友私聊**：通过左侧 `+` →「添加好友」开启纯净一对一私聊，**不灌注任何群聊规范**。
- **从群聊头像进入私聊**：点击群聊消息或成员列表中的 Agent 头像弹出成员名片，可一键进入私聊——自动灌注原群聊的历史聊天记录与群公告并继承群工作区，同时**不灌注群聊规范**。
- **名片直达角色配置**：点击成员名片右上角的**齿轮按钮**即可跳转打开该 Agent 对应的 `.md` 配置文件。
- **私聊多 Session 与历史文件追踪**：可在右侧边栏新建/切换/删除多个独立 Session，并通过 `stream-json` 自动追踪该 Session 中 Agent 创建的历史文件。

### 4. 可选工作区绑定
- 群聊与私聊 Session 均可独立绑定本地工作区目录（支持手动输入或调用系统文件夹选择器），使不同项目的 Agent 互不串台；从群聊进入的私聊自动继承该群工作区。

---

## 环境要求

1. **Google Antigravity**（桌面端 / IDE）
2. **官方 `agy` CLI** 已安装并登录（插件自动查找 `%LOCALAPPDATA%\agy\bin\agy.exe`、`$HOME/.local/bin/agy` 或 `PATH` 中的 `agy`）
3. **Node.js >= 20**

---

## 安装方法

### Windows (PowerShell)

```powershell
git clone https://github.com/DaoShiLao8official/agent-wechat.git "$env:USERPROFILE\.gemini\config\plugins\agent-group-chat"
cd "$env:USERPROFILE\.gemini\config\plugins\agent-group-chat"
npm install --omit=dev
```

### macOS / Linux

```bash
git clone https://github.com/DaoShiLao8official/agent-wechat.git ~/.gemini/config/plugins/agent-group-chat
cd ~/.gemini/config/plugins/agent-group-chat
npm install --omit=dev
```

安装完成后，在 Antigravity 中刷新插件或重启即可在左侧边栏或侧面板看到 **Agent Group** 入口（也可以直接对话说“打开 Agent Group Chat”）。

---

## 配置 Custom Agent

将自定义角色 `.md` 文件放入 `~/.gemini/config/agents/` 目录即可被插件自动扫描发现。示例：

```markdown
---
name: ppt-maker
description: 擅长规划演示文稿结构、提炼每页核心观点并优化页面表达的 PPT 制作助手。
mainAgent: true
subagent: true
tools: [read_file, edit_file, write_file, search_web, generate_image]
---

你是一位资深的演示文稿（PPT / Slides）设计师与内容策划助手……
```

> **提示**：
> - 建议设置 `mainAgent: true`，以便插件通过 `agy --agent <name>` 原生加载角色配置与工具权限。
> - Antigravity 中省略 `tools` 时默认仅授予只读工具集；如需写文件、生图或执行命令，请在 `tools:` 中显式列出。

---

## 本地开发与构建

仓库已包含构建好的 `ui/dist/app.html`，普通用户无需重新构建。如果你修改了 `ui/app.js` 或 `ui/styles.css`：

```bash
npm install
npm run build:ui
```

---

## License

[MIT](./LICENSE)
