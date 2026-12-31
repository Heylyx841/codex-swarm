# 参与开发

从 main 建分支，保持一次 PR 解决一个问题。请写明复现步骤、预期、实际结果、测试环境和已运行的命令。界面改动请附合成数据截图。涉及安全问题请读 [SECURITY.md](SECURITY.md)。

在仓库根目录用 Node.js 24 或更新版本执行 `npm test`。核心测试不需要安装包、Codex 账号或模型。它们在系统临时目录生成独立数据库，输出路径便于排查。可以预先把 `SWARM_TEST_DIR` 设为已有的专用绝对目录。测试产物保留在该目录。

UI 测试需要本机 Chrome 和可解析的 Playwright。可在开发副本中运行 `npm install --no-save --package-lock=false playwright`，然后运行 `npm run test:ui`。测试以临时浏览器配置验证实时消息、回放、历史切换与 5,000 条消息分页，使用模拟 MCP 宿主。

改动角色或恢复逻辑时，请覆盖自定义角色、重复绑定、已停止成员和旧轮次。发布时同步 package.json、插件清单、.mcp.json 兼容路径和 panel.mjs 的版本。
