# Agent Group Chat (Codex Plugin)

一个为 **OpenAI Codex** 打造的仿微信桌面端多 Agent 群聊与私聊插件（MCP App）。  
支持随时将跨项目的 **Custom Agents** 拉入独立群聊或添加为私聊好友，通过本地官方 `codex app-server` 驱动，直接使用你的 Codex 订阅配额（无需额外 API Key，无任何反代）。

> 本分支（`codex`）为 **OpenAI Codex** 适配版本；如需 **Google Antigravity** 版本，请切换到 [`main`](https://github.com/DaoShiLao8official/agent-wechat/tree/main) 分支。

---

## 核心特性

### 1. 仿微信 4.0 桌面端界面
- **左侧可收起会话列表**：统一展示多个群聊（九宫格拼图头像）与私聊好友（单头像），支持搜索、未读红点/角标、**实时工作状态提示**（如“正在读取 xxx”“正在执行命令”）、悬停修改群名称与删除。
- **右侧信息栏**：群聊模式展示 4 列成员网格、`+ 添加`、群聊名称（点击可修改）、群公告、工作区、**自由讨论模式开关**、**无限制模式开关**、**桌面通知与铃声开关**、多会话列表与群文件；私聊模式展示好友简介、工作区、无限制模式开关、桌面通知与铃声开关、多 Session 列表与历史文件。
- **浅色 / 深色主题自适应**：自动跟随 Codex 宿主主题切换。
- **离线 LaTeX 数学公式渲染**：内置 KaTeX，支持公式渲染与选中复制还原 LaTeX 源码。

### 2. 群聊协作与上下文防爆炸设计
- **原生 `codex app-server` 驱动**：基于官方 Codex App Server 双向 JSON-RPC 协议驱动各成员，完整保留原有全部交互机制：
  - **实时工作状态细分**：实时解析思考、执行命令、文件修改、联网搜索、查看/生成图片、MCP 工具调用、子任务委派等具体动作。
  - **原生「群问卷」卡片（`request_user_input`）**：Agent 发起交互式询问时自动暂停回合，在聊天流中呈现微信风格「群问卷」卡片；提交后立即恢复原 Thread 无缝继续。
  - **中途主动汇报进度**：长任务/多步工具调用期间，Agent 随工具调用输出的阶段说明会实时分段上屏（带轻量「进度」标识），无需等到整轮结束。
  - **交互式权限确认 & 无限制模式**：默认在聊天栏上方弹出「权限确认」卡片供允许/拒绝；也可开启「无限制模式」开关默认通过所有权限申请（在任意群聊开启后，新建群聊默认继承开启）。
  - **桌面通知与铃声提醒**：工作完成、群问卷待填写、权限待确认或执行异常时自动弹出系统通知并播放区分提示音，支持一键静音开关。
- **民主「自由讨论模式」**：按群独立开启，支持 AI 成员间有序自由交流：
  - **带 `@` 直接唤起**：无论用户还是成员发出带 `@` 的消息，直接同时唤起且只唤起所有被 `@` 的成员，不走抽签。
  - **不带 `@` 举手摇色子**：通过轻量快模型并行收集其他成员的发言意愿与权重（意愿度 + 陪跑保底加权，刚发言者下轮禁报），摇色子选出 1 位中签者唤醒完整会话回复，无穿插、全员不举手则自然收口。
  - **可控上限与实时动态**：无人类插话默认最多自由接力 6 轮（可自定义上限），聊天栏上方实时展示举手与抽签动态，支持一键「暂停接力」或「继续」。
- **多群聊 & 多会话完全隔离**：每个群聊支持多个独立会话与从任意消息处分叉，拥有独立的成员列表、消息记录、群文件目录、群公告、工作区与独立 Codex `threadId`。
- **简短沟通 + 群文件按需读取**：支持 `<group_file>` 自动保存 `.md` 群文件、`<split/>` 拆分多气泡、`<send_image>` 渲染本地/生成图片，避免群聊上下文爆炸。
- **群公告（项目级 `AGENTS.md`）**：在前端 UI 直接编辑项目介绍与约束，自动同步给本群所有 AI。
- **群管理员任务派发与自动验收**：用户可将任意 AI 设为群管理员，管理员可通过 `@角色名` 唤起其他成员派发任务并在完成后自动验收。
- **成员名片与个性化配置**：支持自定义成员头像（图片/文字/颜色）、为每个成员单独选择 Codex 模型与思考深度（`low` / `medium` / `high` / `xhigh` / `max` / `ultra`），以及右键头像 `@` 提及或终止当前回复。

### 3. 好友私聊与多 Session 管理
- **独立好友私聊**：通过左侧 `+` →「添加好友」开启纯净一对一私聊，**不灌注任何群聊规范**。
- **从群聊头像进入私聊**：点击群聊头像弹出成员名片，可一键进入私聊——自动灌注原群聊历史记录与群公告并继承群工作区，同时**不灌注群聊规范**。
- **名片直达角色配置**：点击成员名片右上角的**齿轮按钮**即可跳转打开该 Agent 对应的 `.toml` 或 `.md` 配置文件。
- **私聊多 Session 与历史文件追踪**：可在右侧边栏新建/切换/删除多个独立 Session，自动追踪该 Session 中 Agent 创建与修改的文件。

---

## 环境要求

1. **OpenAI Codex**（Codex Desktop App / Codex CLI）
2. **官方 `codex` CLI** 已安装并登录
3. **Node.js >= 20**

---

## 安装方法

本分支已内置零依赖单文件服务端（`dist/server.mjs`）与前端产物（`ui/dist/app.html`），无需 `npm install`，可直接通过 Codex CLI 一键安装：

```bash
# 1. 添加 GitHub 仓库的 codex 分支作为插件市场
codex plugin marketplace add DaoShiLao8official/agent-wechat --ref codex

# 2. 安装并启用插件
codex plugin add agent-group-chat@agent-wechat
```

安装完成后重启或刷新 Codex Desktop，即可通过对话说“打开 Agent Group Chat”或从插件入口打开面板。  
插件持久化数据默认存储在 `~/.codex/plugin_data/agent-group-chat`（可通过环境变量 `AGENT_GROUP_CHAT_DATA_DIR` 或 `--data-dir` 覆盖）。

---

## 配置 Custom Agent

将自定义角色 `.toml`（Codex 原生格式）或 `.md`（Frontmatter 格式）文件放入 `~/.codex/agents/`（全局）或工作区 `.codex/agents/` 目录即可自动扫描发现。

### Codex 原生 `.toml` 示例

```toml
name = "ppt-maker"
description = "擅长规划演示文稿结构、提炼每页核心观点并优化页面表达的 PPT 制作助手。"
model = "gpt-6.3-astra"
model_reasoning_effort = "high"
developer_instructions = """
你是一位资深的演示文稿（PPT / Slides）设计师与内容策划助手……
"""
```

同时兼容原有的 `.md` Frontmatter 角色文件格式（可直接将原有 `~/.gemini/config/agents/*.md` 复制到 `~/.codex/agents/`）。

---

## 本地开发与构建

仓库已包含构建好的 `dist/server.mjs` 与 `ui/dist/app.html`，普通用户无需重新构建。如果你修改了 `server.mjs`、`ui/app.js` 或 `ui/styles.css`：

```bash
npm install
npm run build
```

---

## License

[MIT](./LICENSE)
