# dsh-superagent

Planning and task discussion can inspect the project read-only and search public information. Attachments use the selected runtime’s actual capabilities: path-first originals, up to three fresh small inline images, and bounded API/local-model text/PDF/Office tools. Changes and execution still require the existing authorization. See [M2+M3 acceptance](docs/acceptance-native-file-m3-2026-12-04.md).

AGENTS memory now follows idle background extraction: native conversations remain continuous within a task/work item, eligible sources wait six idle hours, and task summaries are merged in same-project batches. API models have no context compaction yet; the runtime and Agent editors explain this limit. See [memory behavior](docs/project-memory.md).

Independent verification follows the user-approved plan. The master may omit a verifier; completed results then explicitly retain `verification=not_requested`. Plans with a verifier still require independent acceptance. Path-backed results retain versions and expected SHA-256 hashes; changed files invalidate current acceptance. Historical metadata is retained without promising recovery of overwritten file bytes. See [optional verifier acceptance](docs/acceptance-optional-verifier-2026-12-03.md).

Delivery candidates belong to the current plan; historical versions require explicit `reuse_artifact_ids` and fresh acceptance. Verification problems are explained by the master in chat, with replies through the existing composer. Files and check history remain in the file menu. See [plan isolation and chat feedback](docs/acceptance-delivery-plan-isolation-2026-12-04.md).

Built-in worker roles are consolidated into five orthogonal presets (`researcher` 调研, `analyst` 分析, `executor` 执行, `document_builder` 内容制作 absorbing the former `reporter`, and `verifier` 验证) with strict three-layer prompt isolation: `职责描述` and Skill names go only to the master for member routing, `AGENTS.md` contains only worker-side professional guidelines, and host scene protocols are injected dynamically. Legacy `reporter` members and custom edits in SQLite remain preserved and usable.

> 本目录是 **AGENTS** 的实现目录。项目整体说明、本地启动和模型接入见[根目录 README](../README.md)及[模型与运行时接入指南](../docs/model-integration.md)。下文保留原 DSH 插件说明与历史开发记录；涉及本机安装、账户及验收的描述仅代表当时记录。

> **Research prototype for reference only, not an official DeepSeek product.** This code grew out of our team's day-to-day development work, with much of the engineering done by coding agents. Treat it as research code, not production-ready software. It may still contain bugs, and its coding style and engineering practices may be inconsistent. Review and adapt it before using it in your own environment.
>
> We have adapted it for publication, so it is not identical to our internal version or the implementation described in *Exploring Super-agent Design: Towards a More Autonomous Agent System*. Some designs discussed in the article are directions for future development and are not implemented in this prototype.

dsh-superagent is a proactive coding agent for one GitHub repository, packaged as a bundle for [DeepSeek Harness](https://www.deepseek.com/en/harness/). It listens to GitHub and, optionally, Feishu. When someone allowed asks the agent for work, it opens a work item, works on it in its own agent session and directory, and answers in the original conversation, for example with a pull request. A web panel shows what needs a person.

It is also a way of working with an agent: **take as little human attention as possible, and give as much value as possible.** An agent that can act for a whole team can also waste a whole team's attention, so it acts only when asked or when a rule the team wrote allows it, and speaks only when someone must act or can use a result. [docs/000-philosophy.md](docs/000-philosophy.md) explains the principle and what it asks of the operator.

## Setup

Setup has many steps, so an agent does it with you. Ask your coding agent:

> Read SETUP.md in this repository and set up dsh-superagent with me.

It asks one short question at a time, shows the full plan once, and then installs and configures everything. [SETUP.md](SETUP.md) is what it follows.

## Documentation

Web messages appear immediately inside the scrollable transcript, with **发送中** beneath the same user message. HTTP acknowledgement updates that row and releases the composer before background refresh finishes. Server IDs reconcile saved records without duplicate bubbles or scroll jumps. Failed sends retry their original request and key while preserving a newer draft. See [transcript sending acceptance](docs/acceptance-message-transcript-2026-12-02.md).

The local workspace now provides **新聊天** and **最近对话** for unassigned chats. Project conversations stay in that project's **运行时** view, keeping the main project navigation compact. Ordinary chat can request a managed team plan. Opening **规划模式** takes the discussion to **会议室**. After the user confirms a draft, the project opens the linked task in **运行时** for execution planning and approval. See [project meetings](docs/meetings.md).

Independent conversation/task scopes share up to seven master-call slots; background memory also occupies a slot with its own one-job limit. Ordinary-chat follow-ups automatically attempt native/next-step steering, with an explicit queue choice; queued cards retain guidance and withdrawal. Codex uses native steering, Claude acknowledges original-stream UUIDs, DSH confirms native inbox claims and compatible APIs consume input before their next request. AGY ACP now sends a prompt to the original running session immediately; only its dedicated strict-text stream waits for the current turn. Unknown delivery is never replayed. See [attachment, QQ and live-guidance acceptance](docs/acceptance-attachment-chat-2026-12-02.md).

Images, PDF pages, Office documents and text/code/CSV share per-input budgets rather than a lifetime eight-file limit. Originals stay in the existing attachment archive; ordinary text sends no historical bodies. New and explicitly referenced inputs are selected by ID, with bounded on-demand reads and observations generated in the normal response. Native history containing source bodies is retired at the next logical input boundary with a text handoff. QQ commands support recent conversations, empty-project selection, creating an empty chat and current binding status without invoking an LLM.

QQ C2C buttons automatically send their commands through the message channel. Existing callback cards remain receivable with bounded ACKs; explicitly viewing a still-current approval page refreshes its controls without changing the approved scope. Decisions remain queryable with `审批状态 <编号>`, and complete review gates remain enforced. See [real QQ command-button acceptance](docs/acceptance-qq-intake-2026-12-05.md) and [delivery reliability](docs/acceptance-qq-reliability-2026-12-04.md).

Read the numbered documents in order; each builds only on the ones before it.

- [000 Philosophy](docs/000-philosophy.md)
- [001 Domain model](docs/001-domain.md)
- [002 Authorization](docs/002-authorization.md)
- [003 Execution](docs/003-execution.md)
- [004 Prompts](docs/004-prompts.md)
- [005 Panel](docs/005-panel.md)
- [006 Deployment](docs/006-deployment.md): manual setup, configuration, upgrades and troubleshooting
- [007 Architecture](docs/007-architecture.md)
- [008 Cookbook](docs/008-cookbook.md): adding a Source

## Development

`pnpm check` runs the typecheck, the tests and the build.

The local Agent editor loads model catalogs for its current unsaved runtime, retaining inheritance and unlisted saved IDs. DSH uses official native tools; compatible model APIs use AGENTS-owned local file, search, command, public-page fetch and question tools. Both support the master, every built-in worker role and custom roles, while sharing existing scope checks and sandbox services. Codex and agy keep their native loops. Planning, diagnostics and memory calls stay tool-free. Offline host commands, unconfigured web-search backends and external DSH executables remain unsupported. See [basic tools, role verification and limits](docs/acceptance-basic-tools-2026-11-30.md).

Runtime cards show **已接入** for an implemented adapter with an available entry. Saved connection results appear separately, including an unchecked state; missing executables or API addresses retain their own labels. Listing runtimes does not perform inference or create a successful check. Account, model, tool and delivery acceptance remain separate from adapter integration.

Agents now includes a **Skill** section for the shared project library: import a single `SKILL.md` or enter its name, description and body, inspect usage and uninstall. Each Agent independently selects installed skills under **启用项目 Skill** and saves its own configuration. The master can install/uninstall through the host's structured response protocol when explicitly asked, with durable receipts. Definitions stay in this workbench's SQLite KV configuration; bundled GitHub/Feishu definitions are listed initially. Script/resource packages and remote repository downloads are not installed by this text importer. See [Skill management](docs/acceptance-skills-2026-11-27.md).

The Windows cluster increment is documented in [docs/windows-cluster.md](docs/windows-cluster.md), with [configuration acceptance](docs/acceptance-2026-11-27.md) and the earlier [full acceptance report](docs/acceptance-2026-11-26.md). Run `npm run dev:local` to open `http://127.0.0.1:4178`. Use the Workspace composer to give the master a goal, or enter `自检` to probe the configured child agents. Runtime cards expand inline to edit paths and test connections. Agent cards edit the model, agent.md, skills and prompts; child agents can be added, disabled or deleted. Settings persist in the existing SQLite database. Text planning supports Codex App Server and the official Google `agy` CLI. This Windows host has agy 1.5.20 installed with live text connectivity, and now reads its signed-in email/plan, grouped quotas and AI credits; see [AGY account acceptance and limits](docs/acceptance-agy-account-2026-11-29.md). Light, dark and system themes remain available. Approved local work items use native Codex tools; Claude file-only offline execution has separate acceptance, while full agy business tools, approvals and recovery still need live acceptance. LAN access and formal delivery remain pending; desktop application nodes have been removed.

Task memory now retains originals, loads historical context, creates cited master summaries and hands selected facts to dependent roles. See [Task memory](docs/task-memory.md) and the [memory acceptance report](docs/acceptance-memory-2026-11-27.md). The database migrates to schema 13 in the same Store; native execution requires an approved scope and immutable Agent bindings. See [native tool acceptance](docs/acceptance-native-tools-2026-11-27.md).

Ordinary Chat is always available without a project; its conversations retain their own memory and do not query project history. Each project has a collapsible workspace with its own inbox, task center and runtime collaboration records. Agents and Settings are global configuration pages. Formal plans require a project. Projects can be deleted from navigation after confirmation; their tasks and memories remain accessible in Deleted Projects, and recreating the same name uses a separate ID. Legacy tasks remain under the unassigned history entry until the owner assigns one. The master can search same-project task cards and read selected originals on demand, then cite selected conclusions in the receiving worker's task memory. No project summary is generated or automatically loaded. See [project history](docs/project-history.md) and [acceptance](docs/acceptance-project-history-2026-11-27.md).

In Agents → 模型 API, paste the API Key into the password field and save. The local host stores it in the project's `.env.local` as `DEEPSEEK_API_KEY` and reads it immediately for connection checks. Leaving the field empty keeps the saved key. The file is ignored by Git; keys are never returned to the panel or stored in SQLite command receipts. Existing environment-variable configurations remain supported as a fallback.

The Windows cluster's `document_builder` (`内容制作`) role incorporates the former `reporter` scope, creating editable documents, reports, presentation decks, speech scripts and supporting materials within the approved tool scope. The master handles user conversation, relays worker questions through a tool-free session and explains execution results. Internal worker reports remain available in task records. See [the current Windows cluster record](docs/windows-cluster.md) for historical implementation records.

### Child Agent Roles & Configuration

New configurations seed `orchestrator` (`总控`), meeting-only `planner` (`规划`), and **5 built-in child Agent roles** (multiple members can be created under the same role):

- `researcher` (`调研`): retrieves sources, inspects project code/docs, and verifies citations with facts and gaps; does not modify code or decide plans.
- `analyst` (`分析`): runs data analysis, root-cause investigation, option comparison, and risk assessment with verifiable rationale; does not directly implement code changes.
- `executor` (`执行`): implements code, config, or script changes and runs relevant checks against clear goals; escalates major design trade-offs to the master.
- `document_builder` (`内容制作`): creates editable documents, reports, presentation decks, speech scripts, and supporting materials from verified sources without fabricating missing data.
- `verifier` (`验证`): performs independent acceptance checks and counterexample inspection on fixed artifact versions; reports passes, defects, and unverified boundaries without creating or modifying verified artifacts.

**Legacy compatibility**: the former `reporter` (`汇报制作`) role is merged into `document_builder` (`内容制作`) and omitted from new presets. Existing `reporter` members stored in legacy SQLite databases are preserved without automatic deletion or write-back; they display with role label `汇报制作` (`汇报制作（旧版）` in the editor selector), remain usable, and can be switched to another role, disabled (`启用此 Agent`), or deleted (`删除子 Agent`). On read, only exact legacy default descriptions and templates (`workerAgentMd`) upgrade transparently to the new text while preserving any user-edited content and profile version verbatim.

**Adding & configuring child Agents (`Agents → Agent 配置` → `新建子 Agent`)**:

- **Role vs. member separation**: each member has its own **成员名称** and **所属角色** (dropdown with the 5 built-in presets or **自定义角色** with a **自定义角色名** input; system-reserved role identifiers are rejected). Multiple members with distinct specializations can share the same role (**同一角色可添加多名成员**) and are dispatched by unique `agent_id`.
- **Prompt layer separation**:
  - `职责描述` (*仅给总控选人参考，不会发给子 Agent*): sent only to the master in `available_agents` (alongside `id`, `role`, `name`, `runtime`, `model`, and enabled Skill names `{ name }`) for routing; never injected into child Agent instructions.
  - `AGENTS.md` (*发给该子 Agent 自己执行时使用，不会发给总控*): contains only the role's professional instructions (without legacy `## 接入与模型`, `RUNTIME_INSTRUCTIONS`, `## 工作与交付`, or `COMMUNICATION_INSTRUCTIONS`); host scene rules (`COMMUNICATION_INSTRUCTIONS` and approved execution scope on formal work items, or `CONSULTATION_READONLY_INSTRUCTIONS` on read-only consultations) are appended dynamically.
- **Default template status & restore**: the editor indicates **使用角色默认模板** vs **已自定义内容**, offers an explicit **恢复角色默认模板** action, and preserves manually edited `职责描述` or `AGENTS.md` when switching roles or models.
- **`verifier` independent verification gate**: `verifier` is the sole role enforcing host-level independent verification constraints (editor note: *独立验收角色，受宿主只读核查与验收门禁约束*). Independent verification steps (`independentVerification()`) cannot produce or modify artifacts under verification (`delivery.files` must be empty and `write_paths` cannot overlap verified artifacts), and artifact creators cannot self-verify. Custom roles can participate in read-only consultations and formal execution, and cannot weaken or bypass the `verifier` gate.

## License

[MIT](LICENSE)
