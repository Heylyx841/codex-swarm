# Codex Swarm

[![Tests](https://github.com/Heylyx841/codex-swarm/actions/workflows/test.yml/badge.svg)](https://github.com/Heylyx841/codex-swarm/actions/workflows/test.yml) [![MIT](https://img.shields.io/badge/license-MIT-087968)](LICENSE)

用一个看板跟踪 Codex 原生子代理的分工、消息和复核结果。关闭面板后可以重开，也可以在原会话核对断点、继续未完成的工作。**模型由宿主选择**，插件没有模型清单，也不要求单独的 API Key。

| 消息板 | 成员状态 | 通信回放 |
|:---:|:---:|:---:|
| <img src="docs/board.png" alt="按成员筛选实时消息" width="280"> | <img src="docs/members.png" alt="查看分工和状态" width="280"> | <img src="docs/graph.png" alt="按消息顺序回放通信关系" width="280"> |

上图来自浏览器测试，使用模拟任务和成员。

## 安装

需要 Node.js 24+（`node` 在 PATH 中）及支持插件和原生子代理的 Codex。先用 `node -v` 和 `codex plugin --help` 检查。运行时只使用 Node 内置模块。

```sh
codex plugin marketplace add Heylyx841/codex-swarm --ref main
codex plugin add swarm-panel@codex-swarm
codex plugin list -m codex-swarm --json
```

确认列表中出现已启用的 `swarm-panel`，重新打开 Codex 会话。插件自带 Skill 和 MCP 面板。若已有同名独立 Skill，先核对加载来源，避免混用两个版本。

## 第一次使用

在可读的项目中显式调用技能。可以从技能菜单选择 Swarm，也可输入以下示例。宿主不识别自定义斜杠命令时用 `$swarm`。

```text
$swarm 只读检查这个项目。请一名成员定位启动入口，另一名独立核对 README 的运行步骤。给出文件路径与行号，不改文件。
```

主会话先判断能否并行，再分配任务。看板显示成员、依赖与消息。宿主缺少内嵌面板时可用回环浏览器页面。若任务很小或子代理不可用，主会话会说明原因并串行处理。

| 在原会话输入 | 效果 |
| --- | --- |
| `/swarm status` | 核对实际进度、阻塞和待确认消息 |
| `/swarm board` 或 `/swarm board web` | 重开看板，或使用浏览器视图 |
| `/swarm @check 请复查启动命令` | 给名为 check 的现有成员留言 |
| `/swarm history` | 查看本会话的历史看板 |
| `/swarm resume` | 核对原成员、权限和断点后续接 |
| `/swarm stop @check` 或 `/swarm stop` | 停止指定成员或整个团队，保留已有改动 |

## 配置与边界

- **模型和角色**由当前 Codex 环境及项目规则决定。默认省略模型和推理强度参数。看板的 `auto` 表示未指定强度。
- **本地数据**默认保存在 `~/.codex-swarm/swarm.db`。不希望保存协作记录时，请在调用中明确要求不落盘，技能会跳过看板。
- **平台**核心看板使用 Node 和 SQLite。自动识别桌面后端重启、从浏览器跳转原生会话需要 Windows 和 PowerShell 7。自动续接还需用户明确授权和宿主心跳能力。
- **开发**用 `git clone https://github.com/Heylyx841/codex-swarm.git` 获取源码，在仓库根目录执行 `npm test`。在 VS Code 中用 `code .` 打开。

[安装、配置与排障](docs/guide.md) · [协作协议](plugins/swarm-panel/skills/swarm/references/live.md) · [贡献指南](CONTRIBUTING.md) · [安全说明](SECURITY.md) · [MIT 许可证](LICENSE)
