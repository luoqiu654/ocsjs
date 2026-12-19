---
name: ocs-agent
description: Operate the OCS-Agent MCP server to launch a managed D-drive Chromium browser with ScriptCat, handle human login handoff, monitor online course playback, and automatically answer quiz/exam questions using multimodal inspection and uv Python verification.
---

# OCS-Agent 值守与自动答题规程

本 Skill 用于指导宿主 AI Agent（Codex Desktop / Antigravity 等）通过 `ocs-agent` MCP Server 驱动本地托管 Chromium 与 ScriptCat 中的魔改 OCS 5.0 脚本，实现“除登录/强人机验证外全程免人工干预”的网课学习与自动化答题。

## V1.2 学习通章节测验

仅处理章节测验时优先使用 `launch_browser(mode="tests")`。此模式沿用托管浏览器的登录资料，禁用扩展和自动学习。返回 `disabled_in_test_mode` 属于预期状态。不要等待脚本队列。切换模式会关闭原有托管窗口，先核验未保存的作答。

1. 用 `open_course` 打开课程，登录验证交由用户。用 `list_chapters` 或 `list_chapter_tests` 读取真实目录。完成标记缺失时为未知，禁止将未知视为完成。用 `open_chapter(chapter_id)` 按目录 ID 打开目标。不要自行推算 ID。
2. 用 `get_test_questions` 获取整卷、题序和 paper_id。若 complete 为真，直接核验成绩，不重复作答。遇到图片用 `get_test_images(paper_id,start,count)`，从 1 开始，每批至多 8 张。图片编号与选项序号不同。字形乱码或图片缺失时用 `get_question_image(paper_id,number)` 获取整题截图复核。
3. 用 Python 验算数理题。用 `set_test_answers` 分批传入 `{"paper_id":"当前试卷标识","answers":[{"number":1,"picks":[2]},{"number":2,"picks":[1,3]},{"number":3,"blanks":["文本"]}]}`。题号与选项位置从 1 开始，以本次读取顺序为准。疑题用 `skip_question(paper_id,number)` 留待复核，继续其他题，重新填写后解除标记。
4. 用 `get_selected_answers` 回读，`verify_answers` 检查 missing、mismatch 和 skipped。verified 仅代表 DOM 与预期一致。仅在用户要求完成或提交且 verified 为真时调用一次 `submit_test(paper_id)`。未确认时检查 `get_test_result` 和截图，禁止盲目重试。完成后用 `get_test_result(reload=true)` 核对刷新后目录。只报告平台可见分数。
5. 页面换卷、刷新或切章后重新获取 paper_id。可用 `get_execution_log` 查会话事件。确认无未保存数据时才用 `reset_worker` 重载。恢复只比较同一会话同一试卷的预期，禁止根据旧题号重放。人工验证出现时立即暂停。

## 脚本模式

视频和传统队列使用 `launch_browser(mode="study")`。下文为此模式规程。用 `cancel_question(task_id)` 取消失效任务，用 `skip_question(task_id)` 标记疑题。submit_answer 仅表示桥接收到答案。

## 1. 可用 MCP 工具清单

| 工具名 | 参数 | 用途 |
| :--- | :--- | :--- |
| `launch_browser` | `profile`（默认 `"default"`），`bypass_proxy`（默认 `true`） | 启动 D 盘托管 Chromium，挂载解压版 ScriptCat 与持久化 `userDataDir` |
| `open_course` | `url` | 在托管浏览器中打开网课网址或本地脚本安装地址 |
| `take_screenshot` | `full_page`（默认 `false`） | 截图并返回落盘路径及图像内容，用于判断登录页、验证码或异常弹窗 |
| `wait_for_human_login` | `timeout_sec`（默认 `180`），`target_url_contains?` | 暂停并等待用户手动扫码/登录/验证，限定同站点跳转并校验登录态 |
| `wait_for_question` | `timeout_sec`（默认 `45`） | 阻塞等待 OCS 脚本推送待答题目；返回含 `claim_token`；超时返回 `{ "status": "idle" }` |
| `submit_answer` | `task_id`，`answer`，`note?`，`claim_token` | 向 Bridge 提交标准格式答案，供 OCS 短轮询取走并自动填答 |
| `pause_study` | `reason?`，`close_browser?`（默认 `false`） | 立即暂停浏览器音视频与自动跳章逻辑，并可选关闭浏览器 |
| `resume_study` | 无 | 解除暂停状态，恢复自动学习与音视频播放 |
| `set_study_scope` | `max_major_chapter?`，`chapter_prefix?`，`current_section_only?`，`max_sections?`，`clear?` | 限定自动学习/跳章边界（如仅完成第一章 `max_major_chapter=1`） |
| `close_browser` | 无 | 关闭当前托管 Chromium 浏览器实例并释放 profile 锁 |
| `get_session_status` | 无 | 查询 Bridge 队列、控制状态、脚本真实注册/允许状态、心跳与运行时异常 |

## 2. 启动与首次脚本安装流程

1. 调用 `launch_browser(profile="default", bypass_proxy=true)` 启动 D 盘托管浏览器（强制绕过本机回环代理与系统代理，避免异地风控与 `127.0.0.1` 劫持；若默认端口被其他实例占用将自动切换可用本地端口，并通过一次性 Bootstrap 握手注入凭证）。
2. 调用 `get_session_status()` 核查真实状态字段：
   - 仅当 `userscript_ready === true`（`userscript_build_exists`、`allow_user_scripts_enabled`、`ocs_registered`、`ocs_v1_1_bootstrap_capable` 与 `heartbeat.received` 均满足）时表示脚本真正可用。
   - 若 `userscript_ready_reason` 为 `allow_user_scripts_disabled`：提示用户在 `chrome://extensions` 中为 ScriptCat 开启一次「允许用户脚本 / Allow User Scripts」。
   - 若为 `userscript_not_installed` 或 `userscript_outdated_reinstall_required`：调用 `open_course(bridge.url + "/ocs-agent.user.js")` 引导用户在 ScriptCat 中安装/更新 V1.2 魔改脚本。
3. 若用户指定了学习范围（例如“只完成第一章”或“只看当前小节”），**必须**在进入自动学习前调用 `set_study_scope(...)`（例如 `set_study_scope(max_major_chapter=1)`）。
4. 调用 `open_course(url)` 打开目标网课平台。
5. 调用 `take_screenshot()` 检查当前画面：
   - 若停留在登录页、扫码页或认证页，明确提示用户：“请在弹出的浏览器窗口中完成登录”，随后调用 `wait_for_human_login(timeout_sec=180, target_url_contains=...)`（如已知目标课程 URL 片段建议传入 `target_url_contains`）等待同站点认证跳转完成。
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
   - 核对题型 `type` 与选项 `options`，严格按第 4 节格式规范调用 `submit_answer(task_id, answer, note, claim_token)`（必须透传 `claim_token` 以校验租约归属）。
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

1. **周期巡检**：每连续收到 **3 次** `{"status": "idle"}`（约 2 分钟无新题），调用一次 `get_session_status()` 与 `take_screenshot()` 检查浏览器页面与 `runtime_state` 是否正常（若 `runtime_state.scope_completed === true`，确认已按章节边界停止并向用户汇报；若存在 `runtime_state.last_error` 或 `video_quiz_status === "blocked_needs_review"`，立即暂停并提示用户）。
2. **异常处置与任务暂停**：
   - 用户要求暂停、停止或达到指定章节边界时，**必须**调用 `pause_study(reason=..., close_browser=...)`（或 `close_browser()`）立即停止浏览器播放与后台跳章，禁止仅停止对话轮询而放任浏览器在后台继续刷课。
   - 遇到普通网络波动、视频加载卡死或页面偶发白屏，可提示状态并重新导航或刷新恢复；不得将加载失败的任务视为完成。
   - 遇到 **人脸识别、短信验证码、滑块/点选强人机验证、账号踢出登录**，**立即暂停循环**，明确通知用户人工介入，并在用户处理后重新核对截图或调用 `wait_for_human_login`。
   - **严禁**尝试绕过或自动破解任何 CAPTCHA / 人机验证。
3. 每份试卷结束后记录平台核验结果，切换前检查是否有未完成任务。
