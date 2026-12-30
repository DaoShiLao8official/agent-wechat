# Agent Group Chat (DeepSeek Harness Plugin)

一个为 **DeepSeek Harness (`dsh`)** 打造的仿微信桌面端多 Agent 群聊与私聊原生 Cordis 插件（`dsh-agent-group-chat`）。  
在 DeepSeek Harness Web GUI / Desktop 左侧栏直接集成「Agent 群聊」原生面板，进程内直连当前 profile 的 `ctx.agents` 与 `ctx.llm` 服务，自动复用你已配置的全部模型提供方（DeepSeek、pi-ai、自定义网关等）、工具、权限与认证凭据，无需额外 API Key，零外部运行时依赖。

> 本分支（`dsh`）为 **DeepSeek Harness** 适配版本；如需 **Google Antigravity** 版本请切至 [`main`](https://github.com/DaoShiLao8official/agent-wechat/tree/main) 分支，如需 **OpenAI Codex** 版本请切至 [`codex`](https://github.com/DaoShiLao8official/agent-wechat/tree/codex) 分支。

---

## 核心特性

### 1. 仿微信 4.0 桌面端界面（原生嵌入 DSH 侧栏面板）
- **左侧可收起会话列表**：统一展示多个群聊（九宫格拼图头像）与私聊好友（单头像），支持搜索、未读红点/角标、**实时工作状态提示**（如“正在读取 xxx”“正在执行命令”）、悬停修改群名称与删除。
- **右侧信息栏**：群聊模式展示 4 列成员网格、`+ 添加`、群聊名称（点击可修改）、群公告、工作区、**自由讨论模式开关**、**无限制模式开关**、**桌面通知与铃声开关**、多会话列表与群文件；私聊模式展示好友简介、工作区、无限制模式开关、桌面通知与铃声开关、多 Session 列表与历史文件。
- **浅色 / 深色主题自适应**：自动监听并同步 DeepSeek Harness 宿主浅色/深色主题。
- **离线 LaTeX 数学公式渲染**：内置 KaTeX，支持公式渲染与选中复制还原 LaTeX 源码。

### 2. 原生 Cordis 进程内驱动与群聊协作
- **原生 `ctx.agents` + `ctx.llm` 进程内驱动**：直接复用当前 DSH profile 的全部模型、工具与会话持久化能力：
  - **实时工作状态细分**：实时监听 `agent/assistant-stream` 与 `session/event`，解析思考、执行命令、文件修改、联网搜索等具体动作。
  - **原生「群问卷」卡片（`user-questions/request`）**：拦截 DSH 原生提问事件，在聊天流中呈现微信风格「群问卷」卡片；提交后立即恢复原持久化会话无缝继续。
  - **中途主动汇报进度**：多步工具调用期间，Agent 随工具调用输出的阶段说明实时分段上屏（带轻量「进度」标识）。
  - **交互式权限确认 & 无限制模式**：通过 `approval/request` 瀑布流在聊天栏上方弹出「权限确认」卡片供允许/拒绝；开启「无限制模式」则自动放行并切换 `danger-full-access` 预设。
  - **桌面通知与铃声提醒**：工作完成、群问卷待填写、权限待确认或执行异常时自动弹出系统通知并播放区分提示音，支持一键静音。
- **民主「自由讨论模式」**：按群独立开启，带 `@` 直接唤起被提及成员，不带 `@` 通过 `ctx.llm.stream` 轻量并行举手摇色子选出 1 位中签者唤醒完整 Agent 回复。
- **多群聊 & 多会话完全隔离**：支持群公告（项目级 `AGENTS.md`）、群文件管理、`<group_file>`、`<split/>`、`<send_image>`、群管理员派发与自动验收、成员名片（自定义头像、按成员独立选择 DSH `provider/model` 与思考深度）以及好友私聊。

---

## 环境要求

1. **DeepSeek Harness**（Desktop 客户端或 `dsh web`）
2. **Node.js >= 20**

---

## 安装方法

本插件**零外部运行时依赖**，可直接从 GitHub `dsh` 分支安装到你的 DSH profile（如 `web` 或 `desktop`）：

### 方式一：安装到 `web` profile（CLI）

```bash
dsh plugin --profile web add github:DaoShiLao8official/agent-wechat#dsh
```

然后在 `~/.dsh/profiles/web/package.json` 的 `dsh.profile.bundles` 中加入 `"dsh-agent-group-chat"`（或在 Desktop 插件管理器中添加并启用）。

### 方式二：本地目录安装 / 开发联调

```bash
git clone -b dsh https://github.com/DaoShiLao8official/agent-wechat.git ~/.dsh/local-plugins/dsh-agent-group-chat
dsh plugin --profile web add "link:$HOME/.dsh/local-plugins/dsh-agent-group-chat"
```

安装并启用后刷新页面或重启 DeepSeek Harness，即可在左侧边栏看到 **Agent 群聊** 入口。  
插件持久化数据默认存储在 `~/.dsh/plugin_data/agent-group-chat`（可通过环境变量 `AGENT_GROUP_CHAT_DATA_DIR` 覆盖）。

---

## 配置 Custom Agent

将自定义角色 `.md`（Frontmatter 格式）或 `.toml` 文件放入 `~/.dsh/agents/`（全局）或工作区 `.dsh/agents/` 目录即可自动扫描发现：

```markdown
---
name: ppt-maker
description: 擅长规划演示文稿结构、提炼每页核心观点并优化页面表达的 PPT 制作助手。
---

你是一位资深的演示文稿（PPT / Slides）设计师与内容策划助手……
```

> 兼容原有 `~/.gemini/config/agents/*.md` 与 `~/.codex/agents/*.toml` 角色文件，可直接复制到 `~/.dsh/agents/` 中使用。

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
