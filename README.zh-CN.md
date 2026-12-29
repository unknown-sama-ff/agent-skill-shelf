# Agent Skill Shelf

简体中文 | [English](./README.md)

**面向 Codex、Claude Code 与 Antigravity 的跨宿主技能分层治理（常驻 Core + 按需 Shelf）与本地毫秒级路由工具。**

如果你在 `~/.codex/skills`、`~/.agents/skills`、`~/.claude/skills` 里装了几十甚至上百个技能，把所有 `SKILL.md` 元数据每轮都塞进系统提示词，不仅会显著拉高上下文噪音、降低模型选错/漏选概率，还会导致跨工具重名冲突。

`agent-skill-shelf` 在**不删除、不改动任何原始技能文件**的前提下，把技能分成两层：
- **Core 常驻层（约 15～40 个高频技能）**：保留在宿主原生目录中随时触发；
- **On-Demand Shelf 按需货架（其余技能）**：从原生首屏目录隐藏，需要时由 Agent 毫秒级本地检索后按需读取，或随时一键升/降级。

> 真实多技能工作站实测：原生目录从 **520 条降至 43 条**（目录字符数减少约 **78%**），同时保留 500+ 技能的即时召回与按需启用能力。

---

## 一句话让你的 Agent 自动部署

把本仓库发给 **Codex**、**Claude Code** 或 **Antigravity**，直接粘贴：

```text
请阅读 https://github.com/unknown-sama-ff/agent-skill-shelf 里的 AGENT_SETUP.md，先只读扫描我本机的 skills 和宿主配置并给出常驻 Core 与按需 Shelf 的分层建议，等我确认后再备份部署并跑通验收。
```

你的 Agent 会严格按照 [AGENT_SETUP.md](./AGENT_SETUP.md) 执行：**先只读体检 (`audit`) → 展示方案等你确认 → 自动备份原配置并写入 (`apply`) → 可选补全中英文同义词标签 (`tags`) → 跑通自检 (`doctor`)**。

---

## 工作原理

```text
  ~/.codex/skills   ~/.claude/skills   ~/.agents/skills
          \                 |                  /
           +----------------+-----------------+
                            |
                  [ skill-shelf audit ]
                            |
          +-----------------+-----------------+
          |                                   |
     Core 常驻层                     On-Demand Shelf 按需货架
  (随会话原生加载)                (写入 catalog.jsonl 索引，
   - Codex: 保持启用               从原生首屏目录隐藏)
   - Antigravity: 独立插件                    |
   - Claude: 原生目录            [ skill-shelf find "<关键词>" ]
                                (BM25F + 中英同义词 + CJK 标签)
                                              |
                              +---------------+---------------+
                              |                               |
                         临时用一次                       永久启停切换
                     直接读 SKILL.md                  enable / disable
```

---

## 支持的宿主与原理

| 宿主 | `apply` 行为 | `restore` 还原方式 |
| --- | --- | --- |
| **Codex** | 在 `~/.codex/config.toml` 写入带标记的 `# AGENT_SKILL_SHELF_START` 托管块（自动设置合理预算 `max_context_tokens = 8000`，为非核心及重复副本写入 `enabled = false`，并自动自愈 UI 剥离注释后的游离规则），同时在 `~/.codex/AGENTS.md` 注入路由规则；可选 `--install-hooks` 无损合并 `UserPromptSubmit` 钩子至 `~/.codex/hooks.json` | 仅剥离托管标记块与托管的 `hooks.json` 条目，完整保留原有配置、其他钩子与全部技能文件 |
| **Antigravity** | 生成可独立开关的插件 `~/.gemini/config/plugins/skill-shelf/`，仅同步 Core 技能副本（自动忽略 `config.json` 中 `enabled: false` 的禁用插件）并注入 `always_on` 路由规则；可选 `--antigravity-hide-agents` 为非核心 `~/.agents/skills` 写入可逆的 `disable-model-invocation: true`，可选 `--install-hooks` 在插件内写入 `PreInvocation` `hooks.json` | 删除 `skill-shelf` 插件目录（含插件内 `hooks.json`），并精准还原由本工具写入的 `disable-model-invocation: true`（保留上游自带隐藏的 `user-only` 技能） |
| **Claude Code** | 在 `~/.claude/CLAUDE.md` 注入按需路由块，仅追踪由 `skill-shelf enable` 跨目录复制进来的技能副本；可选 `--install-hooks` 无损合并 `UserPromptSubmit` 钩子至 `~/.claude/settings.json` | 移除 `CLAUDE.md` 托管块、仅清理 `settings.json` 中本工具写入的钩子条目与工具创建的副本，绝不碰用户原有配置与技能 |

---

## 安全与可逆保障

- **零外部依赖**：纯 Node.js（`>=18`）标准库编写，无 `npm install` 供应链风险，全库代码几百行可快速审计。
- **纯本地离线**：无遥测、运行时零外部网络请求、不额外调用付费模型 API。
- **先预览、必备份**：支持 `--dry-run` 预览；写入前自动备份至 `~/.agent-skill-shelf/backups/`。
- **随时一键还原**：`restore` 无损清除所有注入块与插件，恢复部署前状态。

---

## 常用 CLI 命令

```bash
# 1. 只读体检：扫描本机宿主、重复技能、frontmatter 问题与预计节省比例
node bin/skill-shelf.mjs audit

# 2. 预览部署效果（不写任何文件）
node bin/skill-shelf.mjs apply --dry-run

# 3. 执行部署（自动精选 Core 或显式指定 Core；加 --install-hooks 可一键无损注册三宿主自动路由钩子）
node bin/skill-shelf.mjs apply --max-core 30 --codex-budget 8000 --install-hooks
node bin/skill-shelf.mjs apply --hosts codex,antigravity --core "api-design,python-testing" --antigravity-hide-agents --install-hooks

# 4. 增量同步磁盘新增技能到 Shelf 与 Codex 禁用规则（幂等、适合定时任务后台每 5 分钟运行）
node bin/skill-shelf.mjs sync
node bin/skill-shelf.mjs sync --check

# 5. 本地检索（检索前自动轻量同步新增技能，区分 core/shelf/new 并保留同名异内容多来源）
node bin/skill-shelf.mjs find "数据库迁移"

# 6. 动态切换某个技能的常驻 / 按需状态
node bin/skill-shelf.mjs enable postgres-patterns
node bin/skill-shelf.mjs disable postgres-patterns
node bin/skill-shelf.mjs list

# 7. 导出/导入中英文检索标签
node bin/skill-shelf.mjs tags --export --out skills.json
node bin/skill-shelf.mjs tags --set postgres-patterns "postgres,postgresql,数据库,迁移"
node bin/skill-shelf.mjs tags --import tags.json

# 8. 环境自检（含同步漂移、Codex 预算与 Antigravity 20K 扩展预算检查）与无损回滚
node bin/skill-shelf.mjs doctor
node bin/skill-shelf.mjs restore --purge-home
```

---

## 坦诚说明的局限性

- **触发仍依赖提示词规则**：模型偶尔会在看起来很简单的任务上跳过查库；明确点名或遇到复杂专项流程时效果最稳。
- **小众领域词汇与非中英语种**：开箱已内置 BM25F + 英文词干提取 + 常见工程/数据库/DevOps/AI/学术/文档领域的中英文双语同义词扩展；若涉及细分专有术语或其它语种，仍建议按 [AGENT_SETUP.md](./AGENT_SETUP.md) 第 4 步补充一次 `tags` 或在本地 `route-rules.json` 追加规则。
- **Claude Code 原生目录限制**：Claude Code 暂不支持类似 Codex 的单技能 `enabled = false` 开关，因此本工具对其仅管理 `CLAUDE.md` 路由块与跨目录 `enable` 副本。

---

## 本地测试

```bash
npm test
```

全部端到端测试均通过 `--user-home` 与 `--shelf-home` 在临时目录中隔离运行，不会触碰真实用户目录。

## 开源协议

[MIT](./LICENSE)

## 可选的提示词路由（v0.4.0+）

> **v0.6.0**：`apply` 新增可选 `--install-hooks` / `--no-install-hooks` 开关，自动（带备份、无损合并）向 `~/.codex/hooks.json`（`UserPromptSubmit`）、`~/.claude/settings.json`（`hooks.UserPromptSubmit`）及 `~/.gemini/config/plugins/skill-shelf/hooks.json`（`PreInvocation`）注册零 LLM 自动路由钩子；`doctor` 新增 `prompt-hooks` 健康检查，`restore` 会在删除运行目录前自动精准移除托管钩子。
>
> **v0.5.0**：`find` 与 `route` 统一升级为零依赖 **BM25F + 英文词干 + 内置中英双语同义词检索引擎**（`src/bm25.mjs`），为独立 BM25 自动路由增加按技能库规模自适应的 IDF/分数精度闸门（零误触发常规开发提问），新增自定义规则/标签命中后的 ASCII 字面量 BM25 组内重排，并保护上游隐藏（`upstreamHidden`）技能不被模糊自动路由误召回。
>
> **v0.4.1**：修复 `route` 在状态/frontmatter 漂移时的盲区（兼容 `hidden: true` 兜底），修复 Antigravity `enable` 时先复制再清 flag 导致插件内副本仍被隐藏的 bug，兼容带引号/注释的 YAML 隐藏标记，新增纯本地可选 `<shelfHome>/route-rules.json`，并增强 `doctor` 与 `sync --check` 自检。

### 自动安装（推荐，v0.6.0+）

在 `apply` 时加上 `--install-hooks` 即可自动完成三宿主钩子注册（写入前自动备份原 `hooks.json` / `settings.json`，仅增量合并本工具条目，不改动用户原有配置和其他钩子）：

```bash
node bin/skill-shelf.mjs apply --install-hooks
# 如后续只需停用自动路由钩子（保留 Core/Shelf 分层）：
node bin/skill-shelf.mjs apply --no-install-hooks
```

执行 `restore` 时会自动先卸载所有宿主中的托管钩子条目，再清理运行目录。

### 手动配置钩子

若偏好手动注册，可在执行 `apply` 后将对应命令填入宿主钩子配置（请将 `<runtime>` 与 `<shelfHome>` 替换为绝对路径）：

| 触发时机 | 配置文件 | 命令 |
| --- | --- | --- |
| Codex `UserPromptSubmit` | `~/.codex/hooks.json` | `node "<runtime>/bin/skill-shelf.mjs" route --host codex --shelf-home "<shelfHome>"` |
| Claude Code `UserPromptSubmit` | `~/.claude/settings.json` | `node "<runtime>/bin/skill-shelf.mjs" route --host claude --shelf-home "<shelfHome>"` |
| Antigravity `PreInvocation` | `~/.gemini/config/plugins/skill-shelf/hooks.json` | `node "<runtime>/bin/skill-shelf.mjs" route --host antigravity --shelf-home "<shelfHome>"` |

钩子从标准输入读取一份 JSON，向标准输出返回 JSON。它结合显式技能名（兼容非 ASCII 名称）、可选的 `<shelfHome>/route-rules.json` 自定义正则规则（含组内 BM25 重排）、本地标签，以及带精度闸门的 BM25F + 内置中英双语同义词检索，推荐最多三个按需技能路径：

```json
{
  "rules": [
    { "id": "db-zh", "pattern": "(database|数据库)", "skills": ["example-db-skill"] }
  ]
}
```

常见中英文工程/数据库/DevOps/学术等任务现已支持开箱即用的双语检索与路由；针对团队私有词汇或特定领域，可继续补充本地 `tags` 或在 `<shelfHome>/route-rules.json` 配置意图规则（该文件仅存本地，不随仓库分发）。上游自带隐藏的 `upstreamHidden`（`user-only`）技能仅在显式点名或明确写入 `route-rules.json` 时触发，绝不参与模糊自动路由。索引现已记录 `hidden` 状态（兼容带引号/注释的 `disable-model-invocation: true`），即使发生状态与 frontmatter 漂移，`route` 仍可兜底召回被隐藏的技能；`doctor`（新增 `catalog-integrity`、`route-rules` 检查与 Core 副本隐藏冲突检测）及 `sync --check` 会主动报告漂移、失效路径与上游隐藏冲突。请只接入可信技能源。钩子不会执行技能、同步索引或修改宿主配置。安装新技能后请运行 `sync`，卸载运行目录前请先移除钩子。

有会话标识时，`route-state.json` 仅保存最近最多 128 个会话及推荐技能名的哈希值。明确点名（如 `$db-plan`）可重复推荐。路由器不保存提示词，没有会话标识时不做跨轮去重。
