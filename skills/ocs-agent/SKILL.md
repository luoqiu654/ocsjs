---
name: ocs-agent
description: Operate the OCS-Agent MCP server to launch a managed D-drive Chromium browser with ScriptCat, handle human login handoff, monitor online course playback, and automatically answer quiz/exam questions using multimodal inspection and uv Python verification.
---

# OCS-Agent 值守与自动答题规程

本 Skill 用于指导宿主 AI Agent（Codex Desktop / Antigravity 等）通过 `ocs-agent` MCP Server 驱动本地托管 Chromium 与 ScriptCat 中的魔改 OCS 5.0 脚本，实现“除登录/强人机验证外全程免人工干预”的网课学习与自动化答题。

## 1. 可用 MCP 工具清单

| 工具名 | 参数 | 用途 |
| :--- | :--- | :--- |
| `launch_browser` | `profile`（默认 `"default"`），`bypass_proxy`（默认 `true`） | 启动 D 盘托管 Chromium，挂载解压版 ScriptCat 与持久化 `userDataDir` |
| `open_course` | `url` | 在托管浏览器中打开网课网址或本地脚本安装地址 |
| `take_screenshot` | `full_page`（默认 `false`） | 截图并返回落盘路径及图像内容，用于判断登录页、验证码或异常弹窗 |
| `wait_for_human_login` | `timeout_sec`（默认 `180`），`target_url_contains?` | 暂停并等待用户手动扫码/登录/验证，页面跳转后自动恢复 |
| `wait_for_question` | `timeout_sec`（默认 `45`） | 阻塞等待 OCS 脚本推送待答题目；超时返回 `{ "status": "idle" }` |
| `submit_answer` | `task_id`，`answer`，`note?` | 向 Bridge 提交标准格式答案，供 OCS 短轮询取走并自动填答 |
| `get_session_status` | 无 | 查询 Bridge 队列、浏览器当前页面信息及构建产物就绪状态 |

## 2. 启动与首次脚本安装流程

1. 调用 `launch_browser(profile="default", bypass_proxy=true)` 启动 D 盘托管浏览器（强制绕过本机回环代理与系统代理，避免异地风控与 `127.0.0.1` 劫持）。
2. 如为全新 `profile` 或首次使用，先调用 `get_session_status()` 确认 `userscript_ready === true`，然后调用 `open_course("http://127.0.0.1:18432/ocs-agent.user.js")` 引导用户在 ScriptCat 中点击安装魔改 OCS 脚本；安装后脚本会持久化保存在对应 `profile` 中，后续启动无需重复安装。
   - **Chrome 138+（Chromium 145）首次配置提示**：若 ScriptCat 弹出“允许用户脚本 / Allow User Scripts”引导页，请用户在 `chrome://extensions` 中为 ScriptCat 开启一次「允许用户脚本」开关，该状态同样持久化保存在 `.runtime/profiles/<profile>` 中。
3. 调用 `open_course(url)` 打开目标网课平台。
4. 调用 `take_screenshot()` 检查当前画面：
   - 若停留在登录页、扫码页或认证页，明确提示用户：“请在弹出的浏览器窗口中完成登录”，随后调用 `wait_for_human_login(timeout_sec=180)` 等待登录跳转完成。
   - 若已处于课程列表或播放界面，提醒用户确认进入目标课程/章节（如尚未进入），即可进入自动值守循环。

## 3. 后台刷课与自动化答题值守循环

1. **主循环**：持续调用 `wait_for_question(timeout_sec=45)`，严禁在无阻塞工具的情况下自己空转 `sleep`。
2. **收到题目时（返回含 `task_id` 的任务 JSON）**：
   - **图文题**：直接结合返回的多模态 `ImageContent`（以及 `image_files` 路径）读图识别题干与图片选项编号（`[图片1]`、`[图片2]` 等）。
   - **数理计算 / 概率 / 代码输出题**：使用本地 Python 工具链进行精确验算，禁止心算猜题：
     ```powershell
     & 'C:\Tools\uv\bin\uv.exe' run python -c "..."
     ```
   - **专业课冷门题**：如用户指定了本地课件/资料目录，优先检索本地资料核实后再作答。
   - 核对题型 `type` 与选项 `options`，严格按第 4 节格式规范调用 `submit_answer(task_id, answer, note)`。
3. **极简进度输出**：
   - 每提交一题，在对话中仅输出单行极简进度，例如：
     `✓ [single] <task_id> 已提交`
   - **严禁**在对话中输出长篇解题过程或选项分析，避免消耗上下文并保持日志清晰。

## 4. `submit_answer` 答案格式契约（强制执行）

调用 `submit_answer` 时，`answer` 字段**严禁**夹杂解释性文字、题号或多余标点，必须严格遵循以下格式：

- **单选题 (`single`)**：仅输出唯一正确选项的**完整正文**（务必去除 `A.`、`B.`、`A、` 等前缀，防止网课乱序选项错选）。
- **多选题 (`multiple`)**：各正确选项的完整正文（同样去除选项字母前缀）用 `#` 拼接，例如 `选项一正文#选项二正文`。**严禁**返回 JSON 数组。
- **判断题 (`judgement`)**：统一归一化为 `正确` 或 `错误`（不要输出 `对`/`错`、`True`/`False` 或 `√`/`×`）。
- **填空题 (`completion`)**：多个空的答案按顺序用 `#` 拼接，例如 `第一空#第二空`。
- **图片选项题**：当题干或选项含 `[图片N]` 占位符且正确选项为图片时，直接输出 `[图片N]`（多选图片用 `#` 拼接，如 `[图片2]#[图片4]`），OCS 脚本会自动将其还原为原始图片 URL 完成匹配点击。

## 5. 周期巡检、异常处置与会话轮换

1. **周期巡检**：每连续收到 **3 次** `{"status": "idle"}`（约 2 分钟无新题），调用一次 `get_session_status()` 与 `take_screenshot()` 检查浏览器页面是否仍在正常学习。
2. **异常处置**：
   - 遇到普通网络波动、视频加载卡死或页面偶发白屏，可提示状态并重新导航或刷新恢复。
   - 遇到 **人脸识别、短信验证码、滑块/点选强人机验证、账号踢出登录**，**立即暂停循环**，明确通知用户人工介入，并在用户处理后重新核对截图或调用 `wait_for_human_login`。
   - **严禁**尝试绕过或自动破解任何 CAPTCHA / 人机验证。
3. **上下文窗口防爆**：单个会话每累计完成 **25 题** 或完成一个完整大章节后，主动提示用户新开会话继续值守（持久化 `profile` 会自动保留登录态与已装脚本）。
