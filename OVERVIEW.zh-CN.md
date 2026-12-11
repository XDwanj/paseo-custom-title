为所有工作区（包括非 Git 目录）提供可自定义的全局工作区标题生成提示词，并直接复用 Paseo「元数据生成」中配置的模型。

## 工作原理

新建工作区并携带首条消息时，插件在 `workspace.create.before` 中记录首条提示词并设置非阻塞防覆盖占位，避免 Paseo 内置标题生成覆盖自定义结果（同时保留 Worktree 的 Git 分支自动命名）。随后在 `workspace.create.after` 中异步调用 Paseo 原生隐身后台 Agent（`background: true`、`autoArchive: true` 并附带 JSON 输出 Schema），按「设置 > 主机 > 元数据」中解析出的 Provider 与模型生成标题，并通过 `paseo.workspaces.ref(id).setTitle(...)` 写回。

若先创建空工作区、稍后再发送首条消息，插件会在 `agent.turn.after` 中读取首条消息并自动补生成标题。

## 配置要求

需要 Paseo 0.16.0 或更高版本，且主机上至少有一个已启用的 Provider。无需单独配置 API Key、账号或外部工具。插件直接复用「设置 > 主机 > 元数据」里的模型配置：手动模式严格按所选列表执行，自动模式按 Paseo 内置轻量模型顺序匹配并回退到已启用的默认模型。

在「设置 > 插件 > Custom Title」（或在 Command Center 中搜索 "Custom Title settings"）即可在线修改全局标题提示词、最大字符数与开关。

## 设置与功能

- 在 Paseo 设置页直接编辑全局标题风格提示词与最大字符数（8 至 80 个字符），保存后立即生效，支持一键恢复默认。
- 在设置页实时查看当前复用的元数据生成模式与模型。
- 随时开启或关闭全局自定义标题。
- 可选优先尊重仓库根目录 `paseo.json` 中已配置的 `metadataGeneration.title.instructions`。
- 可选为空工作区在首轮对话结束后自动补生成标题。
- 重新生成标题时默认以最近的用户消息为主、首条消息作背景（过滤“继续”“ok”等确认类消息），避免任务中途转向后标题仍停留在开头；可在设置中关闭。
- 支持随时重新生成任意工作区（含老会话）标题：点击工作区顶栏 Sparkles 按钮、在重命名弹窗输入 `/ai`（或 `/ai <补充提示>`）、在输入框运行 `/retitle [可选补充提示]`、通过 Command Center 触发，或由其他插件写入 `paseo-custom-title.retitleRequest` 工作区 metadata 信号触发。

## 数据访问与限制

生成标题时，插件会通过 Paseo 原生后台 Agent 接口，将工作区首条消息（重新生成时为首条消息加最近几条用户消息，合计最多 3,000 字符）、附件文件名及可选的 `/retitle` 提示发送给 Paseo 元数据生成所配置的 Provider 与模型。启用「优先尊重仓库 paseo.json」时，插件仅向上只读检查最近的 Git 仓库根目录是否存在 `paseo.json`。插件设置通过 Paseo 主机级插件设置接口保存为 JSON，不下载或安装任何外部软件，也不发起 Paseo 之外的直接网络请求。

限制说明：本插件仅自定义工作区标题；Commit 信息、PR 摘要和 Worktree 分支名仍由 Paseo 内置元数据生成及各仓库 `paseo.json` 控制。由于 Paseo 暂未提供取消内置元数据生成的钩子，内置后台调用仍可能运行，但不会覆盖本插件接管的标题。

## 更多 Paseo 插件

同作者的其他 Paseo 插件，可与 Custom Title 搭配使用：

- **[Tree Sidebar](https://github.com/NightWatcher314/paseo-tree-sidebar)** — 多代理树形侧边栏，将子代理、后台任务和跨 worktree 会话按血缘嵌套展示，支持内联搜索筛选、置顶与折叠。内置与 Custom Title 的联动，支持在侧边栏一键 **AI 重新命名**。
- **[Reply Quote](https://github.com/NightWatcher314/paseo-reply-quote)** — 在桌面端/Web 端通过划词条、在 iOS/Android 通过引用弹层与对话大纲，引用任意一段 Agent 回复到输入框。
- **[Live Browser](https://github.com/NightWatcher314/paseo-live-browser)** — 宿主机共享实时 Chromium 浏览器，Agent 自动操作的同时你可以在桌面或手机实时观看并随时接管。
- **[Usage Bridge](https://github.com/NightWatcher314/paseo-usage-bridge)** — 将任意可执行脚本接入 Paseo 用量面板，统一监控中转站、第三方服务商或自定义 API 的配额、窗口与余额。
- **[Paseo Loader](https://github.com/NightWatcher314/paseo-loader)** — 将 Paseo 生成回复时的默认点阵替换为旋转符号、轮播状态词与脉冲三点，支持自定义词库与主题配色。
