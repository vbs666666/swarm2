# Swarm²

多 Subagent 协作编排的 MCP 插件，支持同时调度 `codex`、`claude`、`dsh`、`gemini`、`opencode` 和自定义 CLI。

在 Antigravity 里提供原生侧边栏面板。在 Claude Code、Codex CLI、Cursor、Windsurf、Gemini CLI、OpenCode 里通过 MCP 提供 12 个 `swarm2_*` 工具，并自动给出本地 `127.0.0.1` 网页看板地址。

## 安装

可以直接把本仓库地址发给你的 Coding Agent，让它按下面的步骤完成安装和检查。

### 1. 拉取仓库

```bash
git clone https://github.com/vbs666666/swarm2.git ~/.gemini/config/plugins/swarm2
```

放到其他目录也可以，后续命令从仓库根目录运行即可。

### 2. 接入你的 Coding Agent

```bash
# 自动检测本机已装客户端并写入 MCP 配置
node bin/swarm2.mjs install all

# 或只装某一个
node bin/swarm2.mjs install claude --scope user
node bin/swarm2.mjs install codex --scope user
node bin/swarm2.mjs install cursor --scope project --cwd /abs/repo/path
```

支持的目标：`claude`、`codex`、`cursor`、`windsurf`、`gemini`、`opencode`、`antigravity`、`all`。Codex 会保留原有 `config.toml` 注释和其他 server；支持技能目录的客户端会一并软链 `skills/swarm2/SKILL.md`（不支持软链时回退复制）。

检查安装和本机 CLI 情况：

```bash
node bin/swarm2.mjs doctor
```

只想手动复制配置时，打印对应片段：

```bash
node bin/swarm2.mjs print-config claude
```

通用 MCP 配置：

```json
{
  "mcpServers": {
    "swarm2": {
      "command": "node",
      "args": ["/abs/path/to/swarm2/server/mcp-server.mjs"]
    }
  }
}
```

### 3. 打开本地看板

```bash
node bin/swarm2.mjs ui            # 启动 http://127.0.0.1:<port>/ 并打开浏览器
node bin/swarm2.mjs ui --no-open  # 只打印地址
```

非 Antigravity 客户端调用 `swarm2_dashboard` 时，也会自动启动本地看板并在返回值里附上 `webUrl`。

### 4. 更新

使用 `swarm2` 工具或 CLI（`ui`、`doctor`、`cli`）时，会在后台检查更新（每 6 小时最多一次）。只有 git 工作区干净且可 fast-forward 时才拉取，不写任何客户端钩子。

手动更新：

```bash
node bin/swarm2.mjs update
```

## 主要能力

- **Subagent 管理**：只展示本机已安装的内置 CLI 和你添加的自定义 CLI。可以在设置面板 `Subagent` 标签页配置启用/禁用、模型、推理强度、默认权限、联网/看板协作/派发子任务开关以及自定义 CLI。
- **权限配置**：和 `Subagent` 合并在同一标签页，支持全局和单个会话两级限制：最高沙盒级别、允许联网、允许再派生子任务、允许新建 Git worktree、允许使用的 Subagent 列表和受保护路径。
- **四项独立权限**：派发时按需组合 `sandbox`（`read-only` / `workspace-write` / `danger-full-access`）、`network`、`collab`（是否接入留言板与产物）、`canSpawn`（是否允许继续派发子任务）。DSH 开启联网需要 `danger-full-access`。
- **默认共享工作区**：`ownedPaths` 不重叠的 worker 可以并行写文件，重叠时自动排队。只有显式传 `workspace: "worktree"` 才会创建 Git worktree。
- **留言板与看板**：支持多频道、`replyTo` 子话题、`silent: true` 静默记录、共享产物（`artifact://<id>`）、`all_done` 等待、成员关系图和 SVG 导出。

## 常用环境变量

- `SWARM2_DATA_DIR`：指定数据目录（默认 `<repo>/.data`）。
- `SWARM2_AUTO_UPDATE`：设为 `0` 时关闭使用时的后台自动更新检查。
- `SWARM2_RULES_FILE`：指定个人规则文件（默认 `rules/AGENTS.local.md`）。
- `SWARM2_WEB_PORT`：固定本地网页看板端口（默认随机空闲端口）。
- `SWARM2_EXPORT_DIR`：指定 SVG 导出目录（默认 `~/Downloads`）。
- `SWARM2_TIER` / `SWARM2_MAX_CONCURRENT`：配额档位和并发上限（`1..64`）。
- `CODEX_BIN` / `CLAUDE_BIN` / `DSH_BIN` / `GEMINI_BIN` / `OPENCODE_BIN`：覆盖 CLI 路径。
- `SWARM2_CLAUDE_BARE`：设为 `1` 时，Claude `pure: true` 回合会额外传 `--bare`（默认关闭，保留 OAuth/钥匙串登录）。

## 开发与测试

```bash
cd ui && npm install && npm run build   # 仅修改 ui/src/ 时需要
node --test tests/*.test.mjs
```

## License

MIT，见 [LICENSE](LICENSE)。
