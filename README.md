# OCS Agent

OCS Agent is an agent takeover plugin for online course tasks. It combines an OCS userscript, an OCS Agent Skill, and a local OCS Agent MCP server.

- **OCS userscript** runs inside the course page and handles video, reading, task points, and page integration.
- **OCS Agent Skill** tells an agent how to inspect courses, solve questions, handle images, pause safely, and verify results.
- **OCS Agent MCP server** provides the local browser, bridge, chapter catalog, test paper, answer verification, submission, recovery, and execution log tools.

The project is designed for an agent to take over a learning task through an explicit control loop. The agent owns task state, page scope, answer readback, and platform result checks.

## V1.2 changes

V1.2 introduces a dedicated chapter test mode. It uses the saved browser profile while disabling ScriptCat and automatic course progression, so a test session is isolated from video playback and chapter jumping.

The test workflow is:

```text
list_chapter_tests
    -> open_chapter
    -> get_test_questions
    -> get_test_images or get_question_image
    -> set_test_answers
    -> get_selected_answers
    -> verify_answers
    -> submit_test
    -> get_test_result(reload=true)
```

The MCP host rejects stale leases, paused tasks, cross-chapter tasks, changed papers, duplicate submissions, incomplete papers, and selection drift. It records recent execution events without storing answers, cookies, or access tokens.

## Plugin layout

```text
codex-desktop/
  .agents/plugins/marketplace.json
  plugins/ocs-agent/
    .codex-plugin/plugin.json
    .mcp.json
    skills/ocs-agent/SKILL.md

packages/mcp-host/
  src/bridge.ts       local task and control bridge
  src/browser.ts      persistent Chromium host
  src/exam.ts         isolated chapter test engine
  src/index.ts        MCP tools

packages/scripts/
  src/projects/cx.ts  Chaoxing course integration

scripts/build-agent.cjs  locked build and regression entry point
docs/ocs-agent-v1.2.md   operating and validation notes
```

## Installation

Requirements are Node.js, the repository dependencies, and the managed Chromium runtime used by the project.

```powershell
pnpm install --frozen-lockfile
node scripts/build-agent.cjs
```

The build runs resolver tests, MCP and Chromium integration tests, TypeScript compilation, and userscript packaging. Successful output is published to `dist/`.

Register `codex-desktop/` as a local plugin marketplace in the agent host. The bundled MCP configuration uses the repository-relative entry point `packages/mcp-host/dist/index.js`, so it does not depend on a developer drive letter or username.

## Study mode and test mode

Use `launch_browser(mode="study")` for the traditional ScriptCat course workflow. Confirm `userscript_ready`, the heartbeat page, and the ScriptCat script version before handing over the course.

Use `launch_browser(mode="tests")` for chapter tests. Open the course, select the chapter catalog, call `list_chapter_tests`, and use the returned chapter ID with `open_chapter`. Do not infer chapter IDs from titles.

Images are returned with explicit numbering. The number of an image is separate from the number of an answer option. Mathematical questions should be checked with a local calculation before submitting. If the question or its options are ambiguous, use `skip_question` and keep the paper open for review.

## Safety and boundaries

The plugin does not solve CAPTCHA, face verification, SMS verification, or other human verification. It pauses when those states appear. It also refuses to submit a paper until the page selections match the agent's expected answers.

The test engine supports ordinary single choice, multiple choice, judgement, completion, image options, graded review pages, slow loading, and refreshed result verification. Rich text editors, matching questions, institution-specific pages, long offline recovery, and a real unfinished paper still require site-specific validation.

## Validation

The V1.2 local suite includes 222 existing resolver cases, five agent resolver cases, six MCP and Chromium integration cases, a real Chaoxing catalog read, a real graded-paper read, image rendering checks, and a refreshed score check. The real course verification read 75 catalog entries, identified 16 chapter tests, read 30 questions from Chapter 4 Test 2, and confirmed its platform score after reload.

## License

The project retains the upstream OCS license. See [LICENSE](LICENSE).
