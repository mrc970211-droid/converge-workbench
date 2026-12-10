# Converge 工作台

Converge 是一个在 Windows 本机运行的工作台，支持项目、群聊、Bot、技能、记忆、任务和文件交付。

## 启动

1. 安装 Node.js 24，确认 `node --version` 可以显示版本。默认界面通过本机 Microsoft Edge 打开。
2. 解压源码后双击 `Start.cmd`，或在源码目录执行 `node launcher.mjs`。首次启动会在 `data/` 创建本机数据库。
3. 停止后台时，在同一目录执行 `node launcher.mjs --stop`。

## 配置模型

- Codex CLI 和 Antigravity CLI 由用户自行安装和登录。工作台会查找本机可执行文件，也可以用 `WORKBENCH_CODEX_EXE` 或 `WORKBENCH_ANTIGRAVITY_EXE` 指定路径。
- 在「设置 → 电脑与模型 → 新增接入」登记自定义本地 CLI 或 OpenAI 兼容 API。通用 CLI 使用标准输入和标准输出，参数一行一项。
- 保存后在 Bot 详情的「CLI」里选择执行后端。API 密钥可以通过接入设置引用本机环境变量。
- ComfyUI 生图通过回环地址 `http://127.0.0.1:8188` 调用。需要时自行安装 ComfyUI 和相应模型。

## 源码布局

- `ui/` 是工作台界面、内置图标和头像素材。
- 根目录的 JavaScript 模块负责本机服务、任务与接入。启动和核心界面使用 Node.js 的内置模块。
- `window-host/WorkbenchWindow.cs` 是可选的 Windows WebView2 窗口源码。源码版默认用 Edge 打开界面。

## 本地数据

项目、聊天、上下文、记忆、附件、运行日志和接入设置都在用户自己的 `data/` 里产生。这个目录适合独立备份，也已从 Git 跟踪中排除。
