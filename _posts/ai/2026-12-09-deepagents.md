---
layout: post
title: "Deep Agents 学习笔记"
date: 2026-12-09 00:00:00 +0800
categories: ai
keywords: "Deep Agents, LangChain, LangGraph, Agent Skills, OpenSandbox"
description: "记录 Deep Agents 的工具循环、任务规划、文件和记忆管理、子 Agent、Skills、沙箱及人工中断。"
---

## 一、Deep Agents 是什么

Deep Agents 是 LangChain 团队开发的开源 Python SDK。它复用 LangChain 的工具循环，在上面装配工作区、上下文压缩和子 Agent，适合执行路径要根据材料不断调整的任务。

例如调研 MySQL、PostgreSQL 和 MongoDB 的适用场景时，Agent 可以调用应用接入的搜索工具，把查到的证据存成文件，写报告时按需回读，也可以把 PostgreSQL 的专项调查交给子 Agent，只收回结论和来源。基础的 ReAct 循环也能反复查资料，但如果每次模型调用都带上前几轮的完整网页，输入会持续增长，最初的比较要求也更难定位。Deep Agents 的早期设计受 Claude Code 和深度研究应用启发，将长任务反复用到的文件操作、规划和委派做进同一套 SDK。

官方把这一层称为 Agent Harness。

| 入口 | 适用场景 |
| --- | --- |
| LangGraph | 用节点和条件边强制业务顺序，例如校验输入、调查、独立验证 |
| LangChain `create_agent` | 从工具循环开始，自选工具和 Middleware |
| Deep Agents `create_deep_agent` | 开放式调查、仓库分析或文档交付，直接复用工作区、委派和上下文管理 |
| Codex / Claude Agent SDK | 使用各自产品或 SDK 提供的编码会话、工具、权限和工作区 |

<p style="text-align: center;">
  <img src="/img/ai/deepagents/deepagents-architecture.svg" alt="Deep Agents、LangChain 与 LangGraph 的分工">
</p>

## 二、Agent 如何运行

### 创建 Agent

`create_deep_agent` 接收支持工具调用的模型、搜索等业务工具和可选的 `system_prompt`。工厂装配文件工具、子 Agent 和摘要中间件，并按配置加入 Skills、记忆和人工中断。它把这些配置交给 LangChain 的 `create_agent`，由后者构建模型和工具节点，最后由 LangGraph 编译成可以 `invoke` 或 `ainvoke` 的图。

### 执行任务与更新 State

用户输入进入 `messages`，在 LangChain 中表示为 `HumanMessage`。模型返回的 `AIMessage` 可以是回答，也可以带工具名、参数和调用 ID。LangGraph 调度工具节点执行调用，收到的 `ToolMessage` 用同一个调用 ID 与请求关联。工具结果写回 State 后再调用模型，普通工具循环在模型不再请求工具时返回回答。因此，一次 `invoke` 可能经过多轮推理。

<p style="text-align: center;">
  <img src="/img/ai/deepagents/agent-loop.svg" alt="Agent 接收任务、调用工具并返回结果的过程">
</p>

### 调用示例

`model` 和 `search_tool` 由应用提供。

```python
from deepagents import create_deep_agent


def research_databases(model, search_tool):
    agent = create_deep_agent(
        model=model,
        tools=[search_tool],
        system_prompt=(
            "你负责数据库技术调研。优先查阅官方文档，"
            "从数据模型、事务和典型业务场景三个方面进行比较。"
            "报告中附上资料来源，对无法确认的内容注明原因。"
        ),
    )

    result = agent.invoke({
        "messages": [{
            "role": "user",
            "content": "调研 MySQL、PostgreSQL 和 MongoDB，写一份适用场景对比报告。",
        }],
    })

    return result["messages"][-1].content
```

## 三、任务规划

`write_todos` 让模型用一份清单记录调查范围和进度。每项包含任务描述 `content` 和状态 `status`，后者可取 `pending`、`in_progress` 或 `completed`。例如，查完三款数据库的官方资料后，模型可以把收集资料标为 `completed`，把比较事务支持改为 `in_progress`。工具每次替换整份清单，提交时要带上仍需保留的条目。

### 启用任务清单

早期的 `create_deep_agent` 默认装配 `TodoListMiddleware`。从 Deep Agents 0.7.0 起改为显式启用。中间件已经提供规划指令，业务提示词只需约定报告范围和来源要求。

```python
from deepagents import create_deep_agent
from langchain.agents.middleware import TodoListMiddleware


def research_with_plan(model, search_tool):
    agent = create_deep_agent(
        model=model,
        tools=[search_tool],
        middleware=[
            # 任务管理中间件，继承 LangChain 的 AgentMiddleware。
            # wrap_model_call：向系统消息追加任务规划 prompt。
            # tools / state_schema：注册 write_todos 工具，增加 todos 状态字段。
            # 工具被调用时，将清单写入 State，并返回确认消息。
            TodoListMiddleware(),
        ],
        system_prompt=(
            "你负责数据库技术调研，优先使用官方资料。"
            "报告需覆盖三款数据库，附上资料来源，对无法确认的内容注明原因。"
        ),
    )

    result = agent.invoke({
        "messages": [{
            "role": "user",
            "content": (
                "调研 MySQL、PostgreSQL 和 MongoDB，"
                "从数据模型、事务和典型业务场景三个方面写一份对比报告。"
            ),
        }],
    })

    return {
        "report": result["messages"][-1].content,
        "todos": result.get("todos", []),
    }
```

### 清单怎样更新

`TodoListMiddleware` 通过 `PlanningState` 声明 `todos`，并在 `wrap_model_call` 及其异步版本中追加规划说明。模型调用 `write_todos` 后，`_write_todos` 返回 `Command`，一次更新 `todos` 和 `messages`。应用从 `todos` 读取进度，模型从关联本次调用 ID 的 `ToolMessage` 知道清单已更新。

模型自行决定是否创建清单、如何拆分以及何时修改状态。示例在没有 `write_todos` 调用时返回空列表。`completed` 记录的是模型的判断。

## 四、文件与存储

`FilesystemMiddleware` 随 `create_deep_agent` 装配。模型可以把调查笔记写到 `/notes/`，汇总时按需回读。存取由 Backend 执行，同一个路径可以对应 State、磁盘或 Store 中的文件。

| 工具 | 操作 |
| --- | --- |
| `ls` | 列出目录 |
| `write_file` | 创建文件或覆盖现有内容 |
| `read_file` | 从指定位置读取一定行数 |
| `edit_file` | 匹配并替换文本 |
| `glob` | 按路径模式查找文件 |
| `grep` | 搜索文件内容 |
| `delete` | 删除文件或目录，取决于 Backend 是否支持 |

### 选择 Backend

| Backend | 文件位置与生命周期 |
| --- | --- |
| `StateBackend` | 默认后端。文件位于 `State["files"]`，适合任务草稿。有 Checkpointer 时可在同一 thread 恢复 |
| `FilesystemBackend` | Agent 所在机器的目录或挂载卷。只要文件仍在，运行结束后也能直接查看 |
| `StoreBackend` | LangGraph Store 中指定的命名空间。跨会话复用依赖稳定的命名空间，跨进程持久化取决于 Store 实现 |
| `CompositeBackend` | 按路径前缀选择其他 Backend |
| `ContextHubBackend` | LangSmith Context Hub 仓库，可存放共享指令和 Skill |
| `LocalShellBackend` / Sandbox Backend | 额外提供命令执行，前者执行在宿主机，后者交给沙箱 |

### 保存到本地

这里的目录和文件名由应用的产物要求决定。使用 `FilesystemBackend(root_dir=root, virtual_mode=True)` 后，Agent 写入的 `/notes/mysql.md` 对应 `research-workspace/notes/mysql.md`，工具路径以配置的工作区为根。目录约定直接写在业务提示词里，工具操作说明由文件中间件提供。

```python
from pathlib import Path

from deepagents import create_deep_agent
from deepagents.backends import FilesystemBackend


def research_to_disk(model, search_tool, workspace="./research-workspace"):
    root = Path(workspace).resolve()
    root.mkdir(parents=True, exist_ok=True)

    # FilesystemBackend 实现 BackendProtocol，将文件操作落实到本地磁盘。
    # virtual_mode=True 让 Agent 的文件路径以 root_dir 为根目录。
    backend = FilesystemBackend(root_dir=root, virtual_mode=True)

    agent = create_deep_agent(
        model=model,
        tools=[search_tool],
        backend=backend,
        system_prompt=(
            "你负责数据库技术调研，优先使用官方资料。"
            "调研笔记保存在 /notes/，最终报告保存在 /reports/comparison.md。"
            "笔记和报告中附上资料来源。"
        ),
    )

    return agent.invoke({
        "messages": [{
            "role": "user",
            "content": "调研 MySQL、PostgreSQL 和 MongoDB，比较各自适合的业务场景。",
        }],
    })
```

### 按路径选择存储

`CompositeBackend` 采用最具体的匹配前缀，去掉前缀后再交给目标 Backend，列文件时补回前缀。示例将 `/reports/comparison.md` 写到报告目录下的 `comparison.md`，将 `/memory/preferences.md` 保存为当前用户 Store 命名空间中的 `/preferences.md`，其余文件交给 `StateBackend`。

<p style="text-align: center;">
  <img src="/img/ai/deepagents/backend-abstraction.svg" alt="文件工具如何根据路径选择存储位置">
</p>

```python
from pathlib import Path

from deepagents import create_deep_agent
from deepagents.backends import (
    CompositeBackend,
    FilesystemBackend,
    StateBackend,
    StoreBackend,
)


def build_workspace_agent(model, search_tool, store, reports_dir="./research-reports"):
    reports_root = Path(reports_dir).resolve()
    reports_root.mkdir(parents=True, exist_ok=True)

    # 按请求所属的租户和用户划分 Store 中的文件。
    # context 由服务端在认证后提供。
    def namespace(runtime):
        return (
            "research",
            runtime.context["tenant_id"],
            runtime.context["user_id"],
        )

    # 组合后端，按路径把文件操作转发给对应的存储后端。
    backend = CompositeBackend(
        # 未匹配下面路径的文件，保存在当前 Agent State 中。
        default=StateBackend(),
        routes={
            "/memory/": StoreBackend(namespace=namespace),
            "/reports/": FilesystemBackend(root_dir=reports_root, virtual_mode=True),
        },
    )

    return create_deep_agent(
        model=model,
        tools=[search_tool],
        backend=backend,
        store=store,
        # 启用 MemoryMiddleware，从 Backend 加载偏好并注入模型上下文。
        # 中间件也提供记忆更新说明，实际修改仍由模型调用文件工具完成。
        memory=["/memory/preferences.md"],
        system_prompt=(
            "你是数据库调研助手。"
            "调研笔记保存在 /notes/，最终报告保存在 /reports/comparison.md。"
        ),
    )
```

服务端从认证结果构造 `verified_identity`，包含 `tenant_id` 和 `user_id`，并为用户或任务分配 `user_reports_dir`。这两个隔离范围分别作用于 Store 与磁盘。假设应用已为用户准备偏好文件，可以直接把自然语言请求交给 Agent。

```python
agent = build_workspace_agent(
    model, search_tool, store, reports_dir=user_reports_dir,
)
result = agent.invoke(
    {"messages": [{
        "role": "user",
        "content": "以后帮我调研时，优先查阅官方资料，请记住这个偏好。",
    }]},
    context=verified_identity,
)
```

本地可用共享的 `InMemoryStore` 试验，重启后仍要保留数据时换用持久化 Store。`memory` 负责指定加载路径，写入依赖模型发起文件工具调用。

## 五、子 Agent

专项调查需要多次搜索和核实时，可以交给子 Agent，把工具消息留在它自己的对话里，主 Agent 只接收最终回复。子 Agent 还可以单独配置模型和工具。一次搜索就能回答的问题，直接调用工具可以省去一层模型调用。

### 从规划到委派

```text
主模型理解用户的数据库调研要求
    ↓
调用 write_todos，记录拆分后的任务清单
    ↓
主模型参考清单和已有结果，决定下一步
    ├─ 自己调用搜索、文件等工具完成调查
    └─ 调用 task，指定子 Agent 名称和本次调查要求
            ↓
        task 找到已注册的子 Agent，运行它的工具循环
            ↓
        子 Agent 返回结论，task 将结果交回主模型
    ↓
主模型检查结果，调用 write_todos 更新进度或调整计划
    ↓
继续调查，或汇总最终报告
```

`write_todos` 和 `task` 可以分别使用。写入清单只记录任务。主模型要另行调用 `task` 发起委派，工具返回后也由主模型判断是否更新清单。若必须等各项调查都完成再汇总，可以用 LangGraph 的条件边检查各分支的结果。分支内部仍可让 Agent 自主查找证据。

### 默认与专用子 Agent

工厂默认注册 `general-purpose`，复用主 Agent 的模型、业务工具、Backend 和 Skills。以下是用于装配的配置字典和一次委派的参数示意。

```python
# 默认子 Agent 的基础配置。
GENERAL_PURPOSE_SUBAGENT: SubAgent = {
    "name": "general-purpose",
    # 通用 Agent，用于研究复杂问题、搜索文件和内容，以及执行多步骤任务。
    # 搜索关键词或文件时，如果不确定能在前几次尝试中找到合适的结果，
    # 可以使用这个 Agent 代为搜索。它可以访问与主 Agent 相同的全部工具。
    "description": DEFAULT_GENERAL_PURPOSE_DESCRIPTION,
    # 为了完成用户要求的目标，你可以使用一组标准工具。
    # 调用你的 Agent 只能看到你最后的助手回复，无法看到中间工作过程、
    # 工具结果或进度记录。因此，最终回复必须包含完整答案。
    "system_prompt": DEFAULT_SUBAGENT_PROMPT,
}
```

```json
{
  "subagent_type": "general-purpose",
  "description": "调查 PostgreSQL 的事务、索引和 JSON 支持，优先查阅官方资料，返回主要结论、适用场景及对应的来源链接。"
}
```

注册配置中的 `description` 告诉主模型何时选择该子 Agent，`system_prompt` 约定子模型的工作方式。`task.description` 则作为本次子任务的用户消息。通常由主模型生成这份参数，写明调查范围、输入文件和交付要求。同名子 Agent 可以反复调用，每次默认从新任务描述开始。要继续已有调查，应把结论和笔记路径带进任务描述。

下面为 PostgreSQL 专项调查配置独立模型和搜索工具。

```python
from deepagents import SubAgent, create_deep_agent


def build_research_team(model, researcher_model, search_tool):
    # SubAgent 是配置字典，描述一个子 Agent 的职责和运行配置。
    postgres_researcher: SubAgent = {
        "name": "postgres-researcher",
        "description": "负责 PostgreSQL 技术调研，核实事务、索引和 JSON 支持，返回带来源的结论。",
        "system_prompt": (
            "你负责 PostgreSQL 技术调研，优先查阅官方资料。"
            "返回主要发现、适用场景、待确认问题及对应的来源链接。"
        ),
        "model": researcher_model,
        "tools": [search_tool],
    }

    return create_deep_agent(
        model=model,
        tools=[search_tool],
        # 工厂自动装配 SubAgentMiddleware，无需再手动添加。
        # 它继承 AgentMiddleware，注册 task 工具；本例还由工厂提供委派提示。
        subagents=[postgres_researcher],
        system_prompt=(
            "根据用户需求组织调研并汇总结果，结论附上资料来源。"
        ),
    )


# model、researcher_model 和 search_tool 由调用方提供。
agent = build_research_team(model, researcher_model, search_tool)
result = agent.invoke({
    "messages": [{
        "role": "user",
        "content": "比较 MySQL、PostgreSQL 和 MongoDB 的事务、索引及 JSON 支持，"
                   "其中 PostgreSQL 交给专门的调研助手调查，最后汇总适用场景。",
    }],
})
print(result["messages"][-1].content)
```

自定义配置省略 `model` 或 `tools` 时，会分别沿用主模型或继承主 Agent 的业务工具。`tools=[]` 取消继承业务工具，工厂仍会装配文件工具。子 Agent 自己的 Skills 和附加中间件分别由 `skills` 和 `middleware` 指定。注册同名的 `general-purpose` 可以替换默认实现。

也可以用 `CompiledSubAgent` 的 `name`、`description` 和 `runnable` 注册已编译的 LangGraph 图。它自行配置模型、工具、Skills 和 Backend，输出 State 需要有 `messages` 供 `task` 提取回答。

### 对话隔离与文件协作

<p style="text-align: center;">
  <img src="/img/ai/deepagents/subagent-isolation.svg" alt="子 Agent 的独立对话与文件协作">
</p>

默认隔离模式会筛选父 State 中可传递的字段。子图独立更新状态，完成后回传允许更新的公共字段。使用 `StateBackend` 时，子 Agent 可以读取输入快照里的文件，主 Agent 在收到更新后也能读取它写入的笔记。同批并行任务各自从输入快照开始。协作依赖文件更新时，应在接收更新后再启动下一项任务。

工厂装配的子 Agent 使用同一个 Backend。磁盘和 Store 中的文件可在同一权限范围内访问，并行写同一路径也可能彼此覆盖。可以将不同数据库的调查笔记分别保存，由主 Agent 汇总后统一写报告。独立对话只提供上下文隔离，进程和租户隔离需要由运行环境及工具授权实现。

实验性的 `mode="fork"` 可以携带父对话继续工作。它适合依赖已有历史的任务，代价是带入更多输入。

### 并行与后台执行

主模型在同一轮生成多个 `task` 调用时，工具层可以并行执行，父模型等本批工具返回后再继续。使用 `ainvoke` 时，应用异步等待这批工具执行完成。要立即返回任务 ID 并独立查询进度，可以用 `AsyncSubAgentMiddleware` 对接 Agent Server。

| 工具 | 操作 |
| --- | --- |
| `start_async_task` | 启动远端 thread/run 并返回任务 ID |
| `check_async_task` | 查询状态及已完成的结果 |
| `update_async_task` | 在原 thread 提交调整，按中断策略处理旧运行 |
| `cancel_async_task` | 请求取消任务 |
| `list_async_tasks` | 查看跟踪中的异步任务 |

服务端配置目标 `graph_id`、地址和鉴权，并记录本地任务与远端 thread/run 的对应关系。对查询做限频，对长任务设置超时，显式处理取消失败和失联。委派时给出范围、预算和交付要求，主 Agent 收到结果后核对来源和遗漏项。外部写入仍需由工具校验权限并保证幂等。

### 其他分工方式

| 方式 | 谁控制任务与结果 |
| --- | --- |
| 普通 Tool | 函数或服务执行一次查询或转换 |
| SubAgent | 主模型发起委派，子模型运行自己的循环，结果返回主 Agent |
| LangGraph 子图 | 程序定义接入点、路由与 State 映射，子 Agent 本身也可由子图实现 |
| Supervisor | 协调者选择工作者，主 Agent 通过 `task` 协调多个子 Agent 是一种实现 |
| Handoff | 接手的 Agent 继续与用户交互 |
| 独立 Agent 服务 | 单独通过 API 或队列接收任务，独立管理运行和扩缩容 |

## 六、Agent Skills

一个 Skill 是由 `SKILL.md` 和可选资源组成的目录，可以单独分发。数据库调研 Skill 可以约定如何核实版本、区分内置功能和第三方扩展，以及如何处理证据不足的结论。调查对象、比较维度和交付位置由本次请求或应用配置确定。

| 机制 | 在调研中的职责 |
| --- | --- |
| System Prompt | 规定 Agent 的角色和通用要求 |
| Skill | 按需加载调查流程、规则和配套资源 |
| Tool / Function Calling | 执行具体的搜索、读文件或校验操作 |
| MCP | 通过协议提供工具、资源和提示模板 |
| SubAgent | 运行独立的 Agent 循环以完成委派，也可使用 Skill |
| RAG | 召回相关资料，例如团队已有的数据库选型记录 |

### 目录与元数据

```text
database-research/
├── SKILL.md
├── references/
│   └── evidence-rules.md     # 资料选择和证据核实规则
├── scripts/
│   └── check_sources.py      # 可选的来源记录校验脚本
└── assets/
    └── comparison-template.md  # 可选的报告模板
```

`SKILL.md` 是必需入口，YAML frontmatter 后接工作说明。下面的入口可单独使用，目录树中的其他文件按需添加。

```markdown
---
name: database-research
description: 调研和比较数据库的功能、限制及适用场景，要求查阅资料并提供证据。用于数据库选型、能力对比或专项技术调查。
---
# 数据库调研

1. 从用户请求中确定调查对象、比较维度和版本范围。
   影响结论的条件不清楚时，先澄清或明确说明所采用的假设。
2. 使用可用的搜索和网页读取工具查找资料，优先查阅官方文档。
3. 核对结论适用的版本及使用条件，区分内置功能和第三方扩展。
4. 按用户要求整理结果，附上对应来源；没有证据支持的内容标为待确认。
```

`name` 必须与目录名一致，长度为 1–64 个字符，使用小写字母、数字和连字符。连字符不能出现在首尾或连续出现。跨工具分发时可用 ASCII 小写名称。

| 字段 | 必需 | 说明 |
| --- | --- | --- |
| `name` | 是 | Skill 的标识 |
| `description` | 是 | 1–1024 个字符，描述能力和使用场景 |
| `license` | 否 | 许可证名称或包内许可证文件引用 |
| `compatibility` | 否 | 非空时最多 500 个字符，说明工具、解释器或网络等要求 |
| `metadata` | 否 | 字符串键值，如作者和版本 |
| `allowed-tools` | 否 | 空格分隔的工具声明，标准将其标为实验性 |

Deep Agents 展示 `allowed-tools` 等注解。工具注册和执行授权仍由运行环境负责。自定义作者、版本等信息放在 `metadata` 中。

模型主要靠描述判断任务和 Skill 是否匹配。“帮助处理数据库问题”会与 SQL 优化、故障排查重叠。“调研和比较数据库功能、限制及适用场景”明确了输入和产物，适合作为调研 Skill 的描述。

### 配套资源

- `references/` 放供模型查阅的规则。按事务、索引等主题拆文件，在入口里注明各自的阅读条件。
- `scripts/` 放校验、转换等确定性操作。明确参数、依赖版本、输出和退出码。结果写 stdout，诊断写 stderr。脚本可通过 `__file__` 定位包内资源，并由执行环境限制超时和资源。
- `assets/` 放报告模板、Schema 等材料。大 Schema 可由校验器直接消费，省去向模型发送全文。

资源以 Skill 根目录为基准，用相对路径写进 `SKILL.md`。

### 模型怎样使用 Skill

<p style="text-align: center;">
  <img src="/img/ai/deepagents/skills-progressive-disclosure.svg" alt="Skills 从发现到使用的过程">
</p>

首次运行时，`SkillsMiddleware` 通过 Backend 读取完整的 `SKILL.md` 来解析元数据，系统消息先加入名称、描述和入口路径。模型选中 Skill 后，通常调用 `read_file` 取得正文，再按说明读取资源或调用工具。渐进式披露省的是模型输入，发现阶段仍有文件 I/O。要运行脚本，模型需调用可用的执行工具。脚本和依赖应放在执行环境能访问的位置。

### 接入 Deep Agents

`skills` 接收 Backend 中的来源目录。此例把 Skill 放进项目的 `.agents/skills/`，并限制文件工具对该目录的写入。文件工具权限的作用范围不包含应用接入的 Shell 或其他业务工具。

```python
from pathlib import Path
from deepagents import create_deep_agent
from deepagents.backends import FilesystemBackend
from deepagents.middleware.filesystem import FilesystemPermission


def build_skill_agent(model, project_dir, tools=()):
    # project_dir 由应用确定，目录中已放好需要提供给 Agent 的 Skills。
    backend = FilesystemBackend(
        root_dir=Path(project_dir).resolve(strict=True),
        # 虚拟模式：/ 代表配置的 root_dir。
        # 非虚拟模式：/ 代表操作系统根目录，绝对路径会绕过 root_dir。
        virtual_mode=True,
    )
    return create_deep_agent(
        model=model,
        tools=list(tools),
        backend=backend,
        # Backend 中的虚拟路径，对应 project_dir/.agents/skills/。
        # 工厂自动添加 SkillsMiddleware，提供发现、目录注入等能力。
        skills=["/.agents/skills/"],
        # 禁止 Agent 通过文件工具修改技能包。
        # 这是文件工具的权限规则，不会隔离额外的 Shell 或业务工具。
        permissions=[FilesystemPermission(
            operations=["write"], paths=["/.agents/skills/**"], mode="deny",
        )],
    )


# model、search_tool 和 project_dir 由调用方提供。
agent = build_skill_agent(model, project_dir, tools=[search_tool])
result = agent.invoke({
    "messages": [{
        "role": "user",
        "content": "比较 MySQL、PostgreSQL 和 MongoDB 的事务支持，说明适用场景并附上来源。",
    }],
})
print(result["messages"][-1].content)
```

可以用 `CompositeBackend` 将来源目录路由到独立存储。使用 `StateBackend` 时，可以通过输入 State 的 `files` 和 `create_file_data` 提供入口与资源。发现阶段与后续 `read_file` 必须能访问相同的文件。若应用已经选定 Skill，可用 `pinned_skills` 在下一次模型调用前加载正文。

```python
result = agent.invoke({
    "messages": [{"role": "user", "content": "比较 MySQL、PostgreSQL 和 MongoDB 的事务支持。"}],
    "pinned_skills": ["database-research"],
})
```

### 在 LangChain 和 LangGraph 中使用

用 LangChain 的 `create_agent` 时，手动装配 `SkillsMiddleware` 和 `FilesystemMiddleware`。两者使用同一个 Backend。

```python
from langchain.agents import create_agent
from deepagents.middleware.filesystem import FilesystemMiddleware, FilesystemPermission
from deepagents.middleware.skills import SkillsMiddleware


def build_plain_skill_agent(model, backend, tools=()):
    return create_agent(
        model=model,
        tools=list(tools),
        middleware=[
            # 文件工具中间件，提供 read_file 等工具。
            FilesystemMiddleware(
                backend=backend,
                permissions=[FilesystemPermission(
                    operations=["write"], paths=["/.agents/skills/**"], mode="deny",
                )],
            ),
            # Skill 中间件，发现目录、注入元数据，按配置处理正文加载。
            SkillsMiddleware(backend=backend, sources=["/.agents/skills/"]),
        ],
    )
```

也可以将配置好 Skills 的 Deep Agent 作为 LangGraph 节点。本例的外图只有 `messages`，程序可以在研究节点前后增加校验或分支。进入该节点后，Skill 的选择仍由模型根据任务决定。

```python
from langgraph.graph import END, START, MessagesState, StateGraph


def build_skill_workflow(model, project_dir, tools=()):
    research_agent = build_skill_agent(model, project_dir, tools)
    graph = StateGraph(MessagesState)
    graph.add_node("research", research_agent)
    graph.add_edge(START, "research")
    graph.add_edge("research", END)
    return graph.compile()
```

## 七、上下文与记忆

同一段调查继续追问，用 Checkpointer 恢复 State。新对话复用用户偏好，用 Backend 持久化记忆文件，再通过 `memory` 加载。单次工具结果过大时写入 Backend，累计历史过长时用摘要缩短模型请求。

<p style="text-align: center;">
  <img src="/img/ai/deepagents/context-memory.svg" alt="上下文、会话状态与长期记忆的关系">
</p>

### 会话续接与重启恢复

示例由应用提供 `model` 和 `search_tool`，用 SQLite 保存检查点。

```bash
python -m pip install 'langgraph-checkpoint-sqlite==3.1.3'
```

```python
from pathlib import Path

from deepagents import create_deep_agent
from deepagents.backends import StateBackend
from langgraph.checkpoint.sqlite import SqliteSaver


def build_conversation_agent(model, search_tool, checkpointer):
    return create_deep_agent(
        model=model,
        tools=[search_tool],
        backend=StateBackend(),
        checkpointer=checkpointer,
    )


# 演示数据库的位置由应用选择，不是 Agent 的报告保存位置。
db_path = Path("./demo-checkpoints.sqlite").resolve()
config = {"configurable": {"thread_id": "database-research-1"}}

with SqliteSaver.from_conn_string(str(db_path)) as checkpointer:
    agent = build_conversation_agent(model, search_tool, checkpointer)
    agent.invoke({
        "messages": [{
            "role": "user",
            "content": "比较 MySQL、PostgreSQL 和 MongoDB 的事务支持。",
        }],
    }, config=config)

    # 同一个 thread，只提交这一轮的新消息。
    result = agent.invoke({
        "messages": [{
            "role": "user",
            "content": "再补充说明它们各自适合什么场景。",
        }],
    }, config=config)
    print(result["messages"][-1].content)
```

两次调用使用同一个 `thread_id`。LangGraph 在第二次调用时加载原来的消息和 `StateBackend` 文件，应用只提交新消息。

重启后重新初始化模型、工具和 Agent，打开同一个数据库并传入原来的 `thread_id`。可以用 `get_state(config)` 核对历史。新的 ID 对应另一段会话。

```python
with SqliteSaver.from_conn_string(str(db_path)) as checkpointer:
    agent = build_conversation_agent(model, search_tool, checkpointer)

    # 先确认数据库中确实存在这条 thread 的历史。
    snapshot = agent.get_state(config)
    print("已保存的消息数：", len(snapshot.values.get("messages", [])))

    result = agent.invoke({
        "messages": [{
            "role": "user",
            "content": "继续刚才的比较，只列出还需要补充证据的结论。",
        }],
    }, config=config)
    print(result["messages"][-1].content)

    # 新 ID 对应另一段会话，不会自动继承原来的消息历史。
    new_config = {"configurable": {"thread_id": "database-research-2"}}
    assert not agent.get_state(new_config).values
```

SQLite 适合本地单进程演示。`InMemorySaver` 适合在保留同一存储实例的进程内测试会话续接，退出时会丢失历史。服务端应保存会话 ID，并在读取状态前校验当前用户有权访问该会话。

### 加载跨会话偏好

`memory=["/preferences.md"]` 让工厂装配 `MemoryMiddleware`。新 thread 首次运行时，中间件通过 Backend 读取指定文件，将内容加入系统消息。`AGENTS.md` 是常见的命名，实际读取路径由 `memory` 决定。

本地用独立目录存放偏好文件，多用户服务根据已验证身份选目录。示例中的 SQLite 保存会话 State，偏好文件由工作区持久化。也可以用 `StoreBackend`，按用户划分偏好文件的命名空间。

```python
from deepagents.backends import FilesystemBackend


workspace = Path("./demo-user-memory").resolve()
workspace.mkdir(parents=True, exist_ok=True)
preference_file = workspace / "preferences.md"
if not preference_file.exists():
    preference_file.write_text(
        "# 研究偏好\n\n- 优先查阅官方文档。\n",
        encoding="utf-8",
    )


def build_agent_with_memory(model, search_tool, checkpointer, workspace):
    backend = FilesystemBackend(
        root_dir=Path(workspace).resolve(strict=True),
        virtual_mode=True,
    )
    return create_deep_agent(
        model=model,
        tools=[search_tool],
        backend=backend,
        checkpointer=checkpointer,
        # Backend 中的路径，对应 workspace/preferences.md。
        memory=["/preferences.md"],
    )


memory_config = {"configurable": {"thread_id": "database-memory-1"}}
with SqliteSaver.from_conn_string(str(db_path)) as checkpointer:
    agent = build_agent_with_memory(model, search_tool, checkpointer, workspace)
    result = agent.invoke({
        "messages": [{
            "role": "user",
            "content": "比较 PostgreSQL 和 MySQL 的 JSON 支持，并说明来源。",
        }],
    }, config=memory_config)
    print(result["messages"][-1].content)

    # 用于检查加载结果，memory_contents 不属于普通回答内容。
    loaded = agent.get_state(memory_config).values["memory_contents"]
    print(loaded["/preferences.md"])
```

### 保存和刷新偏好

`MemoryMiddleware.before_agent` 看见 State 中已有 `memory_contents` 时会复用它。只改磁盘文件，新 thread 会读取新内容，已加载过的 thread 仍可能引用旧值。在同一会话中需要立即生效时，可以用 `update_state` 刷新当前 thread，保留映射中其他来源。

下面的函数把用户确认的一条偏好追加到磁盘，再同步当前会话状态。使用 Store 时改用相应的 Backend 写入接口。

```python
def remember_preference(agent, config, workspace, preference):
    preference = preference.strip()
    if not preference or "\n" in preference:
        raise ValueError("每次传入一条非空的偏好")
    path = Path(workspace) / "preferences.md"
    content = path.read_text(encoding="utf-8") if path.exists() else "# 研究偏好\n"
    line = f"- {preference}"
    if line not in content.splitlines():
        content = content.rstrip() + "\n" + line + "\n"
        path.write_text(content, encoding="utf-8")

    # 当前 thread 可能已经缓存旧内容，写文件后主动刷新。
    # 保留其他已加载的记忆文件，避免只提交一个路径而丢掉其他来源。
    loaded = dict(agent.get_state(config).values.get("memory_contents", {}))
    loaded["/preferences.md"] = content
    agent.update_state(config, {"memory_contents": loaded})
    return content


with SqliteSaver.from_conn_string(str(db_path)) as checkpointer:
    agent = build_agent_with_memory(model, search_tool, checkpointer, workspace)
    saved = remember_preference(
        agent, memory_config, workspace,
        "每项结论都说明适用版本；没有证据时标为待确认。",
    )
    print(saved)  # 可以核对文件中实际保存的内容。

    result = agent.invoke({
        "messages": [{"role": "user", "content": "按更新后的偏好补充刚才的比较。"}],
    }, config=memory_config)
    print(result["messages"][-1].content)
```

也可以让用户在对话里说“以后优先查官方资料，请记住”。记忆中间件会加入更新说明，由模型决定是否调用 `edit_file`。应用以文件的实际内容确认保存结果，必要时同步已加载的 thread。中间件会跳过缺失文件，需先准备可写的记忆来源。偏好适合记录长期有效的规则，本次搜索材料应另存。示例按单进程、串行修改设计，多进程写入需要统一服务或支持并发控制的存储。

### 卸载大工具结果

默认的文件中间件用字符数估算工具文本大小，阈值约为 20,000 tokens。超过阈值且写入成功时，它将全文保存到 Backend，工具消息保留预览和文件路径，模型可以用 `read_file` 回读。文件工具还有自身的分页或截断规则。

`StateBackend` 下可以检查 `files` 中的 `/large_tool_results/`。换成 `FilesystemBackend` 时，同样的路径会映射到工作区。

```python
with SqliteSaver.from_conn_string(str(db_path)) as checkpointer:
    agent = build_conversation_agent(model, search_tool, checkpointer)
    files = agent.get_state(config).values.get("files", {})
    for path, data in files.items():
        if path.startswith("/large_tool_results/"):
            print(path, "保存字符数：", len(data["content"]))
```

搜索工具仍应按相关度返回有限的文档片段与来源链接，减少后续分段回读。

### 压缩长历史

Deep Agents 默认装配摘要中间件，触发阈值参考模型输入上限，缺少模型数据时回退到固定阈值。需要调整时，传入同名的 `SummarizationMiddleware` 替换默认项。示例的数值应按模型窗口和任务规模选定。

```python
from deepagents.middleware.summarization import SummarizationMiddleware


backend = StateBackend()
summary = SummarizationMiddleware(
    model=model,  # 也可以传入应用已初始化的独立摘要模型。
    backend=backend,
    trigger=("tokens", 60000),       # 估算上下文达到该规模时触发。
    keep=("messages", 12),          # 保留最近的消息。
    trim_tokens_to_summarize=12000,  # 送去生成摘要的旧历史预算。
)
with SqliteSaver.from_conn_string(str(db_path)) as checkpointer:
    agent = create_deep_agent(
        model=model,
        tools=[search_tool],
        backend=backend,
        checkpointer=checkpointer,
        middleware=[summary],
    )
    result = agent.invoke({
        "messages": [{"role": "user", "content": "继续调查尚未核实的数据库差异。"}],
    }, config=config)
    print(result["messages"][-1].content)
```

`trigger` 控制压缩时机，`keep` 控制近期消息的保留范围，`trim_tokens_to_summarize` 只限制送去生成摘要的旧历史。超过这部分预算的较早内容需要回查原始资料或归档。中间件会尝试把较早的消息写入 `/conversation_history/`，再用摘要和近期消息构造模型请求。原消息仍可能保留在 State 中，应检查实际模型输入来判断是否压缩成功。版本范围和证据链接等精确信息适合保存在资料文件或结构化 State 中。

## 八、沙箱

需要执行模型生成的 Python 或 Shell 时，先确定命令运行在哪个环境。`StateBackend`、`StoreBackend` 和 `FilesystemBackend` 提供文件操作。`LocalShellBackend` 可以在宿主机执行命令，`root_dir` 和虚拟路径无法限制 Shell 的访问权限。远程沙箱将命令交给隔离环境，由镜像、资源配置和网络规则限制执行。

`FilesystemMiddleware` 根据 Backend 的执行能力向模型提供 `execute`。调用沿着“文件中间件 → Sandbox Backend 的 `execute` → 沙箱内的执行服务”传递。沙箱返回输出和退出状态，框架再把工具结果交给模型。Agent 循环和推理仍在应用侧。

`python3 -c "print(1 + 1)"` 可以直接运行。调用 `python3 /tmp/analyze.py` 时，路径属于沙箱，脚本必须已经写入、上传或预装。命令里写了路径不会触发宿主机文件上传。

### OpenSandbox 部署

生命周期服务创建、续期、暂停、恢复或销毁实例，底层可以使用 Docker 或 Kubernetes。SDK 直连或经代理访问实例内的 `execd`，执行命令和文件操作。

```bash
# 为沙箱服务和测试 SDK 创建独立的 Conda 环境。
conda create -n opensandbox python=3.11 pip -y
conda activate opensandbox
python -m pip install 'opensandbox-server==1.3.0' 'opensandbox==1.3.0'

# 生成 Docker 配置模板，保存在当前目录。
opensandbox-server init-config ./sandbox.local.toml --example docker
```

修改生成的 `sandbox.local.toml`，其余配置保留模板值。将 `api_key` 换成自行生成的随机长密钥，SDK 使用同一值。示例使用阿里云仓库的 `execd` 镜像。

```toml
[server]
host = "127.0.0.1"
port = 8080
api_key = "替换为自行生成的随机长密钥"

[runtime]
type = "docker"
execd_image = "sandbox-registry.cn-zhangjiakou.cr.aliyuncs.com/opensandbox/execd:v1.1.0"

[docker]
network_mode = "bridge"
# SDK 访问沙箱映射端口时使用的地址。
host_ip = "127.0.0.1"
# Docker 仅向本机发布沙箱端口。
publish_host = "127.0.0.1"

[ingress]
mode = "direct"
```

```bash
# 前台运行，保持这个终端打开。
opensandbox-server --config ./sandbox.local.toml
```

另开终端检查管理 API。`/health` 无需 API Key，只能确认管理端点可达，认证与沙箱执行需要分别验证。

```bash
curl --fail http://127.0.0.1:8080/health
```

### 接入 Deep Agents

`OpenSandboxBackend` 由独立的集成包提供，负责把文件和命令操作转发给 OpenSandbox SDK。

```bash
python -m pip install 'langchain-sandbox-opensandbox==0.1.2' 'opensandbox==1.3.0'
```

```python
from datetime import timedelta

from deepagents import create_deep_agent
from langchain_opensandbox import OpenSandboxBackend
from opensandbox import SandboxSync
from opensandbox.config.connection_sync import ConnectionConfigSync

# 这个示例每次都创建并销毁实例，链接不复用
def run_with_sandbox(model, user_message, image, connection_config, tools=()):
    sandbox = SandboxSync.create(
        image,
        connection_config=connection_config,
        timeout=timedelta(minutes=10),  # 实例有效期。
        resource={"cpu": "1", "memory": "1Gi"},
    )
    try:
        backend = OpenSandboxBackend(
            sandbox=sandbox,
            timeout=60,  # 未指定单次超时时，命令默认最多执行 60 秒。
        )
        agent = create_deep_agent(
            model=model,
            tools=list(tools),
            backend=backend,
        )
        result = agent.invoke({
            "messages": [{"role": "user", "content": user_message}],
        })
        return result["messages"][-1].content
    finally:
        # 一次性任务结束后，销毁远端实例并关闭本地 SDK 资源。
        sandbox.destroy()


connection_config = ConnectionConfigSync(
    domain="127.0.0.1:8080",
    protocol="http",
    api_key="填写 sandbox.local.toml 中设置的相同密钥",
)
# model 和 user_message 由调用方提供；镜像应包含 Python 和基础 Shell 命令。
# answer = run_with_sandbox(
#     model, user_message, "python:3.11-slim", connection_config,
# )
```

创建沙箱时的 `timeout` 是实例的有效期，Backend 上的 `timeout` 是单条命令的默认超时。如果要交付沙箱生成的文件，在 `destroy()` 前下载或归档。

`skills=["/skills/"]` 在单一 `OpenSandboxBackend` 下指向沙箱目录。用于模型阅读的指令和参考资料也可以通过 `CompositeBackend` 路由到本地文件或 Store。若沙箱程序要执行 Skill 脚本或读取输入，脚本、依赖和对应文件需要在沙箱内可访问。

### 沙箱复用

镜像预装减少安装依赖的时间，预热池减少新会话等待实例就绪的时间，会话复用则保留同一任务的文件和环境。

#### 重连当前会话的实例

`thread_id` 定位图状态，`sandbox_id` 定位执行环境。应用在 Redis 或数据库中按租户、用户与 thread 保存实例 ID、有效期、镜像版本和占用情况。

1. 校验 thread 的归属。原实例可用时用 `SandboxSync.connect(sandbox_id, ...)` 重连，必要时续期。
2. 原实例不可用时创建或从预热池领取实例，准备输入文件并更新绑定。
3. 用 `OpenSandboxBackend(sandbox=...)` 包装实例交给 Agent。执行结束后归档所需产物，再用 `close()` 关闭本次 SDK 连接。

`close()` 保留远端环境给原会话，`destroy()` 请求销毁远端实例并关闭本地连接。应用按会话保留期限回收，worker 崩溃后也可用绑定记录定位遗留实例。

#### 从预热池领取实例

Sandbox Pool 预先创建实例并保存空闲 ID。`acquire()` 将就绪实例移出库存，连接并检查后交给调用方。比如池里有 A、B，领取 A 后调用 `close()`，A 仍留给原会话。下次领取可以返回 B，A 不会因关闭连接而回池。原会话通过 A 的 ID 重连。库存不足由池补货，空池时按策略直接创建或快速失败。

`max_idle` 限制就绪空闲库存。已领取的实例由应用负责管理，租户并发和活跃实例总量也需单独限制。

<p style="text-align: center;">
  <img src="/img/ai/deepagents/sandbox-lifecycle.svg" alt="沙箱的分配、会话复用与回收">
</p>

#### 实例过期与并发

Checkpoint 只能恢复图状态。实例过期后，先创建新沙箱，从持久化存储恢复输入和产物，更新绑定，再继续原 thread。需要保留的文件应在原实例可用时归档。

多个 worker 操作同一个工作区时，用锁或租约协调写入，提交产物前校验执行者仍持有租约。命令请求超时后先查询执行状态或核对产物，再决定是否重试。涉及外部写入时用业务幂等键防止重复执行。

## 九、人工中断

发布报告前需要确认标题和内容时，可以暂停图的执行，等应用提交用户决定后再继续。这是 Human-in-the-loop（HITL）的一种用法。两种方式都需要 Checkpointer、`thread_id` 和恢复时的 `Command(resume=...)`。

| 方式 | 暂停位置 | 恢复值的处理方 |
| --- | --- | --- |
| `interrupt_on` | 调用工具函数之前 | `HumanInTheLoopMiddleware` 按固定的决定类型处理调用 |
| 工具内 `interrupt()` | 工具代码中指定的位置 | 工具校验自定义恢复值并选择后续分支 |

### 通过配置中断

`interrupt_on` 的键与注册的工具名一致，`allowed_decisions` 指定用户可选的操作。示例用 `published_titles` 记录模拟发布结果。

```python
from deepagents import create_deep_agent
from langchain.tools import tool
from langgraph.checkpoint.memory import InMemorySaver


published_titles: list[str] = []  # 演示记录，不会向实际知识库发布。


@tool
def publish_report(title: str) -> str:
    """模拟发布当前报告，记录发布标题。"""
    # 这里只接收业务参数 title，不会收到 approve、edit、reject。
    # 中间件决定是否调用本函数，以及使用原参数还是用户修改后的参数。
    # 实际项目在这里调用已有的知识库发布接口。
    published_titles.append(title)
    return f"模拟发布完成：{title}"


def build_interrupt_agent(model, publish_report, checkpointer):
    return create_deep_agent(
        model=model,
        tools=[publish_report],
        # 按工具名配置中断，必须与 publish_report.name 一致。
        # 工厂自动添加 HumanInTheLoopMiddleware，在执行工具前暂停。
        interrupt_on={
            "publish_report": {
                "allowed_decisions": ["approve", "edit", "reject"],
            },
        },
        # 保存中断位置和待执行动作，恢复时读取同一 thread 的检查点。
        checkpointer=checkpointer,
    )


# model 由应用提供，publish_report 使用上面定义的工具。
# 内存实现仅用于本地演示，服务重启后恢复需使用持久化 Checkpointer。
agent = build_interrupt_agent(model, publish_report, InMemorySaver())
config = {"configurable": {"thread_id": "database-report-1"}}
```

模型提出工具调用时，中间件返回待处理动作和可选决定，工具尚未执行。应用把用户决定作为恢复值交给中间件，`publish_report` 只接收执行时的业务参数 `title`。

| `type` | 中间件行为 |
| --- | --- |
| `approve` | 使用原参数执行工具 |
| `edit` | 使用 `edited_action` 替换本次调用，示例中是修改后的标题 |
| `reject` | 跳过调用，将拒绝信息返回模型 |
| `respond` | 跳过调用，由人提供替代工具结果。本例未启用 |

<p style="text-align: center;">
  <img src="/img/ai/deepagents/hitl-interrupt.svg" alt="中间件方式的中断与恢复过程">
</p>

### 在工具内部中断

如果要在工具内部校验后暂停，或需要展示计算出的预览，可以在相应位置调用 `interrupt()`。参数是展示给调用方的数据，恢复输入则成为 `interrupt()` 的返回值。本例用布尔值决定继续或取消。

```python
from deepagents import create_deep_agent
from langchain.tools import tool
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.types import interrupt


inline_published_titles: list[str] = []  # 演示记录，不会向实际知识库发布。


@tool
def publish_report_with_interrupt(title: str) -> str:
    """在模拟发布当前报告前，让用户确认标题并决定是否继续。"""
    should_publish = interrupt({
        "kind": "confirm_publish",
        "question": "是否使用这个标题发布报告？",
        "title": title,
    })
    # 恢复后，提交给这个中断的值会成为 should_publish。
    if not isinstance(should_publish, bool):
        raise ValueError("恢复值必须是布尔值 True 或 False")
    if not should_publish:
        return "用户取消了本次发布。"

    # 真正的业务写入应放在确认之后。
    inline_published_titles.append(title)
    return f"模拟发布完成：{title}"


# 这一方案由工具内部负责中断，无需为它再配置 interrupt_on。
agent = create_deep_agent(
    model=model,
    tools=[publish_report_with_interrupt],
    checkpointer=InMemorySaver(),
)
config = {"configurable": {"thread_id": "database-report-inline-1"}}
```

`kind`、`question` 和 `title` 是工具定义的字段。需要支持用户修改标题时，可把恢复值定义成包含决定和新标题的字典，由工具校验。恢复时，LangGraph 重新进入中断的执行节点，`interrupt()` 前面的代码可能重跑。中断前适合做无副作用的校验和预览，发布写入留到确认之后，并按业务幂等键处理重试。

### 恢复中断

两种方式可以复用下方循环。`collect_resume_value` 由应用实现，负责展示中断内容并获取用户输入。对 `interrupt_on`，根据 `action_requests` 和 `review_configs` 按动作顺序构造决定，例如 `{"decisions": [{"type": "approve"}]}`。对工具内中断，按工具约定返回 `True` 或 `False`。

```python
from langgraph.types import Command

result = agent.invoke({
    "messages": [{
        "role": "user",
        "content": "把这份数据库调研报告发布到团队知识库，标题用“数据库事务能力对比”。",
    }],
}, config=config)

while interrupts := result.get("__interrupt__", ()):
    resume_values = {}
    for pending in interrupts:
        print("中断 ID：", pending.id)
        print("中断内容：", pending.value)

        # 应用展示内容并等待用户输入；返回值格式取决于中断的实现方式。
        resume_values[pending.id] = collect_resume_value(pending.value)

    # 按中断 ID 提交各自的恢复值；恢复后可能再次中断，因此继续检查。
    result = agent.invoke(Command(resume=resume_values), config=config)

print(result["messages"][-1].content)
```

保持原 Checkpointer 和 `thread_id`，按中断 ID 提交恢复值。`for` 处理本次返回的多个中断，`while` 检查恢复后是否再次暂停。Web 服务可以先返回中断信息，等用户提交决定后再调用恢复接口。

## 十、流式输出

用 `stream` 或 `astream` 可以边运行边向界面发送文字、工具调用和中断信息。指定 `version="v2"` 后，每个事件都有 `type`、`ns` 和 `data`，可以在一次运行中订阅多种模式。

| 模式 | 数据 |
| --- | --- |
| `messages` | 模型输出的消息片段及元数据 |
| `updates` | 节点更新，例如新增工具消息、任务清单或中断信息 |
| `custom` | 应用代码主动发送的事件，例如搜索开始或结束 |
| `values` | 整份 State 快照，适合需要完整状态的场景 |

示例从流中提取所需字段，避免直接把 State 中的历史和文件内容发给客户端。开启 `subgraphs=True` 后，用 `ns` 区分主图和子图，再结合节点名和标签筛选要展示的文字。

```python
from langchain_core.messages import AIMessage, ToolMessage


def stream_task(agent, user_message, config=None):
    for part in agent.stream(
        {"messages": [{"role": "user", "content": user_message}]},
        config=config,
        stream_mode=["messages", "updates", "custom"],
        subgraphs=True,
        version="v2",  # 使用统一的字典事件格式。
    ):
        source = {"namespace": list(part["ns"])}

        if part["type"] == "messages":
            message, metadata = part["data"]
            # 工具参数可能分片返回，这里只发送普通文字片段。
            if isinstance(message, AIMessage) and message.text:
                if not getattr(message, "tool_call_chunks", None):
                    yield {
                        **source, "type": "text",
                        "message_id": message.id,
                        "node": metadata.get("langgraph_node"),
                        "tags": metadata.get("tags", []),
                        "text": message.text,
                    }

        elif part["type"] == "updates":
            for node, update in part["data"].items():
                if node == "__interrupt__":
                    for pending in update:
                        yield {
                            **source, "type": "interrupt",
                            "interrupt_id": pending.id, "request": pending.value,
                        }
                    continue
                if not isinstance(update, dict):
                    continue
                for message in update.get("messages", []):
                    if isinstance(message, AIMessage):
                        for call in message.tool_calls:
                            yield {**source, "type": "tool_call", **call}
                    elif isinstance(message, ToolMessage):
                        yield {
                            **source, "type": "tool_result",
                            "call_id": message.tool_call_id,
                            "name": message.name, "status": message.status,
                        }
                if "todos" in update:
                    yield {**source, "type": "todos", "items": update["todos"]}

        elif part["type"] == "custom":
            yield {**source, "type": "progress", "data": part["data"]}
```

`tool_call` 表示模型提出调用。如果调用触发了中断，工具仍需等到用户提交决定且允许执行后才会运行。界面用调用 ID 关联 `tool_result`，并区分正常完成、中断等待和运行异常。要显示真实的“开始搜索”，可以在搜索工具里用 `get_stream_writer()` 发出 `custom` 事件。
