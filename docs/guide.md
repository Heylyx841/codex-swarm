# 安装、配置与排障

## 从本地源码使用

在克隆后的仓库根目录执行下列命令。已经按 README 添加远程市场的用户无需重复添加同名市场。

```sh
codex plugin marketplace add .
codex plugin add swarm-panel@codex-swarm
codex plugin list -m codex-swarm --json
```

市场清单位于 `.agents/plugins/marketplace.json`，指向 `plugins/swarm-panel`。该目录包含插件清单、MCP 入口 `panel.mjs` 和 `skills/swarm`。支持路径展开的宿主使用 `${PLUGIN_ROOT}`。若该变量被原样传入，插件会在 `CODEX_HOME`（默认 `~/.codex`）的 `plugins/cache/codex-swarm/swarm-panel/版本号/` 下查找脚本。请保留市场名称和目录结构。修改开发副本后，先确认宿主加载的是哪个缓存版本。

## 验证安装

1. 在终端运行 `codex login status` 检查登录状态。需要登录时使用宿主提供的登录方式。列出已安装插件不需要一次成功的模型调用。
2. 在新会话中输入 `$` 并选择本插件的 Swarm。若同时有独立技能，核对插件名 `swarm-panel` 和技能标识 `swarm-panel:swarm`。只输入普通文本可能不会选中技能。
3. 使用 README 的只读例子。允许读取目标项目、插件内的说明和脚本，以及在专用数据目录写入看板记录。若策略阻止执行，检查具体被拒的操作，无需放开整个用户目录。
4. 在原会话选中技能后输入 `status` 和 `board`。确认看到刚才的任务和实际成员。命令行或无 MCP Apps 界面的客户端可以改用 `board web`。

## 自定义分工

在项目的 AGENTS.md 中描述职责和权限，例如下面这一段。

> 使用 Swarm 时，先由只读成员定位受影响的接口。实现者只修改获准的包。独立复核者只读，报告可复现的失败步骤。沿用宿主模型配置。

如果确实需要指定模型，请在宿主支持的配置或当次请求中明确指定。角色名以宿主实际提供的为准。看板只记录分派信息，无法核验后端实际使用的模型。角色与强度标签各允许 1 到 48 个字符，首字符为英文字母，其余可用英文字母、数字、点、下划线和短横线。任务名用小写字母开头，最多 32 个字符，只含小写字母、数字、下划线。

## 数据与重启

默认目录位于当前用户主目录。可在启动 Codex **之前**设置 `SWARM_DATA_DIR` 为专用绝对路径。确保 MCP 进程和执行 Skill 的终端都继承同一设置。PowerShell 示例为 `$env:SWARM_DATA_DIR = Join-Path $HOME 'swarm-data'`，POSIX shell 示例为 `export SWARM_DATA_DIR="$HOME/swarm-data"`。重启宿主后生效。切换目录不会迁移旧记录。不要在正常会话设置测试专用的 `SWARM_TEST_DIR`，它优先于前者。

面板只读取当前会话关联的看板。成员通过脚本提交摘要，主会话用原生工具派工。浏览器留言进入收件箱，成员离线时可能需要在原会话发 `/swarm status`。查看看板不会主动发起模型回合。

重启后在**原主会话**调用 `/swarm resume`。先核对文件、进程和最后完成的步骤，再继续未完成工作。已停止的成员不会自动重启。若已收尾，附上新的目标，例如 `/swarm resume 再核对一次安装说明`。断点只保存进度摘要，无法还原内存或保证外部写入恰好执行一次。自动续接可能消耗模型额度，细节见[断点协议](../plugins/swarm-panel/skills/swarm/references/live.md#无人值守与断点)。

## 1.5 升级与兼容

- 原有 SQLite 数据保留在原位置。升级前让旧服务完成本轮并关闭，随后重开面板。已打开的旧面板或旧进程可能仍使用旧的事件协议。
- 看板脚本的 start、open、resume 和 continue 返回带轮次的 handle。派工和写入使用本次分派拿到的 handle。旧版不带轮次的命令仅能写第一轮。断点和 MCP 面板仍使用原始看板 ID。
- 续接需要返工时把任务名附在 continue 最后，相关任务和下游会回到等待。无法送达的消息可由主会话核实后通过 dismiss 作废，原消息和理由保留在历史中。
- 面板按钮向原会话发送完整技能名。若客户端只接受技能菜单，请手动选择 Swarm 后发送同一指令。没有可信线程信息的宿主只能刷新已验证的只读关联，其他情况使用 board web。
- 新备用 HTML 以事件逐条追加，保留对旧格式的读取和追加支持。查看新格式需允许执行文件内置的 JavaScript。

## 常见问题

| 现象 | 检查方法 |
| --- | --- |
| 找不到技能 | 检查插件是否启用，重开会话并从技能菜单选择。已有独立安装时确认当前 Skill 的来源。 |
| MCP 握手时连接关闭 | 检查插件版本。1.4.0 在部分宿主上会把路径变量当作普通文件名，请使用 1.4.1 或更高版本。确认宿主能找到 Node，并能读取对应插件缓存。 |
| 面板空白 | 先在同一会话启动团队。确认宿主提供线程标识，终端可用 `CODEX_THREAD_ID`，并且两个进程的数据目录一致。不要伪造标识。 |
| 找不到 node 或 node:sqlite | 在宿主能访问的 PATH 中核对 Node 版本，重新启动宿主。 |
| 无内嵌面板 | 尝试 `/swarm board web`。不要把本机链接发到公开渠道。回环服务也不可用时，使用原生通信或经授权的[文件看板](../plugins/swarm-panel/skills/swarm/references/board.md)。 |
| 成员没有继续 | 检查原线程是否可用、是否已停止、是否有阻塞或等待审批。不要重复派发同一写入任务。 |

## 卸载

先在原会话停止正在运行的团队并确认相关心跳已暂停，然后执行以下命令。第二条会移除这个市场源。

```sh
codex plugin remove swarm-panel@codex-swarm
codex plugin marketplace remove codex-swarm
```

独立数据目录由用户管理。保留它可以在重新安装后继续核对历史。
