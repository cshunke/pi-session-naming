# pi-session-naming

Pi 的自动会话命名扩展。会话标题会在后台生成，`/resume` 里直接可读；你自己设置的名称始终优先。

[English](README.md) | 简体中文

## 功能

- **后台自动命名**：首次用户输入后，根据用户原话和少量会话上下文（目录、首次提问、README/AGENTS 标题）静默生成标题，不弹通知。
- **双层标题**：AI 标题和用户标题分开保存。手动设置的名称（`/name`、`--name`、选择器重命名、`/rename <name>`，以及自动生成的 `/rename`）会覆盖 AI 标题，自动命名不会把它改回去。清除可见名称时，回退到已保存的 AI 标题。
- **`/rename` 命令**：`/rename <name>` 手动设置名称；`/rename` 不带参数时，从对话最后 1000 个字符生成新名称，生成期间不会阻塞输入框。
- **跟随对话语言**：生成的标题使用对话本身的语言，不做翻译。
- **项目前缀**：用户消息或上下文能明确识别客户、项目或产品时，名称由代码拼成 `<project>-<title>`，连字符由代码添加。内部仓库、文件、模块和组件名称不会被当作项目前缀；`Downloads`、`Desktop`、`home`、`tmp` 这类通用目录会被忽略。
- **标题具体**：提示词要求写出具体主题、问题或动作，避免“漏洞修复”“问题修复”“bug fix”“代码修改”这类空泛标签。
- **小模型选择**：命名请求优先使用当前模型所在 provider 的同类小模型（匹配 `haiku`、`flash-lite`、`flash`、`nano`、`mini`、`luna`、`small` 这些常见快模型命名），并优先选择具体模型 id，而不是 `auto/...` 这类路由别名；没有合适的小模型时使用当前模型。
- **模型覆盖**：设置 `PI_SESSION_NAME_MODEL=provider/model`（或精确的模型 id）可以固定命名模型。
- **重试与隔离**：自动命名在后续提问时最多重试三次，用量记为 `session_title`，跳过 print/json 模式和子代理子会话，命名请求也不会写入主对话的 provider 端续写状态。

## 安装

从 GitHub 安装：

```bash
pi install git:github.com/cshunke/pi-session-naming
```

更新已有检出后执行 `/reload`。

## 使用

- 正常开始对话。首次提问后会话名称会在后台生成，不显示通知。
- 手动重命名：`/rename 我的会话名称`。
- 根据对话重新生成名称：`/rename`（不带参数）。模型响应期间不会阻塞输入框。
- 生成的标题还在途中时手动改名，手动名称保持可见，生成出的标题会存进隐藏的 AI 标题层。

## 配置

| 环境变量 | 说明 |
| --- | --- |
| `PI_SESSION_NAME_MODEL` | 用 `provider/model` 或精确模型 id 固定命名模型。指定的模型不可用或没有凭据时，回退到自动选择。 |

## 工作原理

- 在首次用户消息的 `before_agent_start` 事件里，扩展要求命名模型返回 JSON：`{"project": "", "title": ""}`。有项目名时拼成 `<project>-<title>`，否则使用 `<title>`。
- 可见会话名和保存的 AI 标题通过一条自定义会话记录（`auto-session-name`）关联，记录里包含 AI 标题以及当前占用可见名称的 `session_info` 记录 id。恢复会话时，会用最新的 `session_info` 记录核对归属，因此用户改过名的会话保留用户标题，AI 标题继续作为回退可用。
- 话题变化时不会自动重新生成标题；需要新标题时执行 `/rename`。

## 开发

```bash
bun test
```

目录结构：

```text
extensions/auto-session-name.ts   # 扩展实现
test/auto-session-name.test.ts    # 使用 mock Pi API 的单元和集成测试
```

## 限制

- 每个会话只自动命名一次，手动改名或清除名称前不会再次自动运行；不跟踪话题变化。
- print 模式和 JSON 模式，以及子代理子会话，都会被跳过。
- 生成标题的效果取决于所配置的命名模型是否遵守提示词里的 JSON 和语言规则。

## 许可证

MIT
