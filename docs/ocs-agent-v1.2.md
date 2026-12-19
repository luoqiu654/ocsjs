# OCS Agent 1.2.0

使用 Node 运行 `node scripts/build-agent.cjs`。需要已安装锁文件中的开发依赖和项目运行目录里的 Chromium。构建会编译 MCP Host，运行解析器、Bridge、Chromium 和 stdio 回归，再打包用户脚本。脚本输出暂存在 scripts/.ocs-build-*，构建成功后逐文件替换 dist。构建本身不会在 ScriptCat 中安装脚本。

## 测验模式

运行 `launch_browser(mode="tests")`。该模式保留浏览器资料，关闭扩展并阻止视频自动播放。默认 mode 仍为 study，切换时会关闭原有托管窗口。首页读取目录时会选择“章节”标签。读取章节测试用 list_chapter_tests，其他练习可在 list_chapters 查看。open_chapter 接收目录返回的 chapter_id，显式打开章节和自动跳转是不同操作，current_section_only 仅限制自动跳转。

get_test_questions 读取整卷，get_test_images 按图片编号读取，get_question_image 按题号截图。页面显示文字异常时以截图为准。文本和画布均无法读取时保留疑题。每次加载使用新的 paper_id，刷新、选项顺序变化或切换后须重新读取。set_test_answers 的 number 和 picks 均从 1 开始。示例为第二题选第一和第三项。

```json
{"paper_id":"替换为当前ID","answers":[{"number":2,"picks":[1,3]}]}
```

skip_question 标记待复核题目，不会自动猜选。verify_answers 对照当前页面的实际选中状态，不能证明平台已持久保存或答案正确。submit_test 要求整卷复核通过。提交后结果不确定时禁止重复点击。get_test_result(reload=true) 只允许刷新已确认完成的试卷，检查成绩和目录标记。富文本编辑器、连线等无法可靠回读的界面会停止自动提交。

## 脚本模式与恢复

study 模式需要在 ScriptCat 中安装 dist/ocs.common.user.js。通过 get_session_status 核查扩展、实际页面、心跳时间及脚本版本。wait_for_question 和 submit_answer 用于脚本模式。claim_token 必填，过期或跨页面结果会被拒绝。暂停会释放任务，恢复后重新领取，旧 token 无效。

reset_worker 会重载页面，未保存输入可能丢失。测验模式在当前进程中记住最近 32 份试卷的预期值，重新加载后仅比较同一试卷的选中状态，不重放点击。切换浏览器配置或退出会失去这一状态。get_execution_log 返回最近 500 条事件，运行目录 execution-进程号.jsonl 保存事件、时间及标识，不写答案、登录信息或租约。平台判分在 get_test_result 的 graded 中读取。

## 验收边界

本地回归使用临时浏览器资料与模拟页面。生产课程仅核对目录、已批阅试卷和刷新后的成绩。真实未交卷页面的提交按钮、二次确认、网络中断恢复、平台保存和其他学校定制页面仍需现场验收。
