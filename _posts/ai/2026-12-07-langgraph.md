---
layout: post
title: "LangGraph 学习笔记"
date: 2026-12-07 00:00:00 +0800
categories: ai
keywords: "LangGraph, StateGraph, Agent, Checkpoint, MySQL, 子图, RAG"
description: "LangGraph 的状态、调度、持久化、人工中断、工具循环、子图和生产维护。"
---

## 一、图、状态与节点

### 创建图

以下面的文本处理为例创建一张图。

```text
【原文本 "  LangGraph  "】→【去掉首尾空白 "LangGraph"】→【转成大写 "LANGGRAPH"】
```

<p style="text-align: center;">
  <img src="/img/ai/langgraph-state-graph.png" alt="LangGraph 文本处理图，依次执行 trim 和 uppercase">
</p>

```python
from typing import TypedDict

from langgraph.graph import END, START, StateGraph


# State 是两个节点共享的数据，这张图只需要一个 text 字段。
class TextState(TypedDict):
    text: str


def trim(state: TextState) -> TextState:
    # 去掉首尾空白，返回本节点要写回 State 的字段。
    return {"text": state["text"].strip()}


def uppercase(state: TextState) -> TextState:
    # 读取 trim 已经写回的 text，再转成大写。
    return {"text": state["text"].upper()}


builder = StateGraph(TextState)
# 把函数注册为节点，下面用节点名连边。
builder.add_node("trim", trim)
builder.add_node("uppercase", uppercase)

# START 是入口，END 是出口，中间两步按边的顺序执行。
builder.add_edge(START, "trim")
builder.add_edge("trim", "uppercase")
builder.add_edge("uppercase", END)

# 编译后得到可执行的图，invoke() 传入初始 State。
graph = builder.compile()
print(graph.invoke({"text": "  LangGraph  "}))
```

想查看拓扑，可以调用 `graph.get_graph().draw_mermaid()`。需要 PNG 时可以把 `graph.get_graph().draw_mermaid_png()` 返回的字节写到文件，默认渲染方式需要访问 Mermaid 渲染服务。图上能看见节点与连线，运行时的等待、重试次数和缓存命中情况要从输出或事件里看。 [LangGraph 图可视化](https://docs.langchain.com/oss/python/langgraph/graph-api-visualize)

### 状态定义

`TypedDict` 声明 State 的字段和类型，编辑器可以据此检查代码。运行时传入的还是普通字典。在 `class ProductState(TypedDict)` 里写 `name: str`、`label: NotRequired[str]`，意思是调用方可以省略 `label`，提供时应是字符串。写成 `label: NotRequired[str | None]` 才同时允许省略和显式传 `None`。节点还没生成字段时，可以用 `state.get("label")` 读取。

下面把数字 `3`、字符串 `"3"` 和缺字段分别送给三种 Schema。`dataclass` 的构造函数检查必填参数是否提供，Pydantic 的 `StrictInt` 进一步检查传入值本身是不是整数。

<p style="text-align: center;">
  <img src="/img/ai/langgraph-state-schema-types.png" alt="检查三种状态 Schema 的 LangGraph 拓扑">
</p>

```python
from dataclasses import dataclass
from typing import TypedDict

from langgraph.graph import END, START, StateGraph
from pydantic import BaseModel, StrictInt, ValidationError


# TypedDict 声明字典的键和预期类型，类型检查工具可以利用这些信息。
class DictState(TypedDict):
    quantity: int
    summary: str


@dataclass
class DataclassState:
    # dataclass 会生成构造函数。quantity 是必填参数，summary 有默认值。
    quantity: int
    summary: str = ""


class PydanticState(BaseModel):
    # 构造 Pydantic 状态时会做运行时校验。StrictInt 要求输入本身为整数。
    quantity: StrictInt
    summary: str = ""


def inspect_dict(state: DictState) -> dict[str, str]:
    # TypedDict 状态通过字典键读取。缺少 quantity 时，访问这行才触发 KeyError。
    quantity = state["quantity"]
    return {"summary": f"{quantity!r} ({type(quantity).__name__})"}


def inspect_dataclass(state: DataclassState) -> dict[str, str]:
    # LangGraph 根据节点的参数注解构造 dataclass，节点用属性读取字段。
    quantity = state.quantity
    return {"summary": f"{quantity!r} ({type(quantity).__name__})"}


def inspect_pydantic(state: PydanticState) -> dict[str, str]:
    # 进入节点前模型已经校验过 quantity。返回字典只更新 summary。
    quantity = state.quantity
    return {"summary": f"{quantity!r} ({type(quantity).__name__})"}


if __name__ == "__main__":
    cases = (
        (DictState, inspect_dict),
        (DataclassState, inspect_dataclass),
        (PydanticState, inspect_pydantic),
    )

    # 三张图使用同样的单节点拓扑和输入，方便把差异归因到 Schema。
    for schema, inspect_quantity in cases:
        builder = StateGraph(schema)
        builder.add_node("inspect_quantity", inspect_quantity)
        builder.add_edge(START, "inspect_quantity")
        builder.add_edge("inspect_quantity", END)
        graph = builder.compile()

        # 依次观察正确类型、错误类型和缺少字段。第三组保留 summary 作为已声明的输入字段。
        inputs = ({"quantity": 3}, {"quantity": "3"}, {"summary": "缺少数量"})
        for graph_input in inputs:
            try:
                result = graph.invoke(graph_input)
                print(f"{schema.__name__} 读到 {result['summary']}")
            except ValidationError as error:
                print(f"{schema.__name__} 拒绝 {graph_input!r}：{error.errors()[0]['msg']}")
            except KeyError as error:
                print(f"{schema.__name__} 读取字典时缺少字段 {error}")
            except TypeError as error:
                print(f"{schema.__name__} 构造状态对象失败：{error}")
```

```text
DictState 读到 3 (int)
DictState 读到 '3' (str)
DictState 读取字典时缺少字段 'quantity'
DataclassState 读到 3 (int)
DataclassState 读到 '3' (str)
DataclassState 构造状态对象失败：DataclassState.__init__() missing 1 required positional argument: 'quantity'
PydanticState 读到 3 (int)
PydanticState 拒绝 {'quantity': '3'}：Input should be a valid integer
PydanticState 拒绝 {'summary': '缺少数量'}：Field required
```

生产中常见的做法是**在入口用 Pydantic `BaseModel` 接收和校验数据，图内用 `TypedDict` 描述共享状态**。以 FastAPI 为例，把接口参数声明为 `request: OrderRequest`，框架会读取 JSON 请求体并按 `OrderRequest` 校验，通过后才执行接口函数。如果调用方已经拿到一个字典，可以显式调用 `OrderRequest.model_validate(payload)`。拿到原始 JSON 字符串时，用 `OrderRequest.model_validate_json(raw)`。

例如在 `OrderRequest` 里声明 `quantity: int = Field(strict=True, ge=1)`。这样数量必填，字符串 `"3"` 和整数 `0` 都会被拒绝。校验通过后，用 `request.model_dump()` 得到字典，再把图需要的字段传给 `graph.invoke(...)`。图内调用模型或工具时，也可以用对应的 Pydantic 模型校验结果，再把结果写入 State 或执行后续业务操作。

### 输入与输出 Schema

以生成问候语为例。调用方只提交 `username`，图内清理昵称并生成问候语，调用方最后只收到 `result`。

【username】→【prepare_name 清理昵称】→【create_greeting 生成问候语】→【format_result 输出 result】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-input-output-schemas.png" alt="接收用户名并输出问候语的 LangGraph 拓扑">
</p>

```python
from typing import TypedDict

from langgraph.graph import END, START, StateGraph


# 输入 Schema 声明调用方可以传入的字段。
class InputState(TypedDict):
    username: str


# 输出 Schema 决定 invoke() 最终返回哪些字段。
class OutputState(TypedDict):
    result: str


# 内部共享状态包含两份对外 Schema 的字段，再加入处理过程中使用的 nickname。
class SharedState(InputState, OutputState):
    nickname: str


# greeting 是两个节点之间传递的中间值，对外输入和输出都省略了它。
class PrivateState(TypedDict):
    greeting: str


def prepare_name(state: InputState) -> dict[str, str]:
    # 节点只需读取输入字段 username，返回值可以写入已声明的内部字段 nickname。
    return {"nickname": state["username"].strip()}


def create_greeting(state: SharedState) -> PrivateState:
    # 把共享状态中的昵称加工成问候语，交给下一个节点。
    return {"greeting": f"你好，{state['nickname']}！"}


def format_result(state: PrivateState) -> OutputState:
    # add_node() 根据这个参数的 PrivateState 注解登记 greeting，供前一个节点写入。
    print("图内问候语", state["greeting"])
    return {"result": f"{state['greeting']}欢迎学习 LangGraph。"}


if __name__ == "__main__":
    builder = StateGraph(SharedState, input_schema=InputState, output_schema=OutputState)
    builder.add_node("prepare_name", prepare_name)
    builder.add_node("create_greeting", create_greeting)
    builder.add_node("format_result", format_result)
    builder.add_edge(START, "prepare_name")
    builder.add_edge("prepare_name", "create_greeting")
    builder.add_edge("create_greeting", "format_result")
    builder.add_edge("format_result", END)

    graph = builder.compile()
    # 调用时只提供 username。运行结束后，output_schema 从内部状态中取出 result。
    print("对外输出", graph.invoke({"username": "  小黄  "}))
```

```text
图内问候语 你好，小黄！
对外输出 {'result': '你好，小黄！欢迎学习 LangGraph。'}
```

| Schema | 决定什么 |
| --- | --- |
| `input_schema=InputState` | 图公开接收的字段，这里只有 `username`。 |
| `StateGraph(SharedState, ...)` | 图内共享的字段，这里还包含 `nickname` 与 `result`。 |
| 节点参数的 `PrivateState` | 声明内部传递的 `greeting`。 |
| `output_schema=OutputState` | `invoke()` 对外返回的字段，这里只有 `result`。 |

输入输出 Schema 管的是图的接口字段。HTTP 请求体仍可用 Pydantic 做运行时校验。内部字段可能出现在状态流和检查点里，返回给页面前应按实际用途挑选字段。 [LangGraph State Schema](https://docs.langchain.com/oss/python/langgraph/graph-api#schema)

### 状态合并

节点可以只返回本次修改的字段。LangGraph 逐字段合并这些更新。普通字段由新值覆盖，带 `Annotated[字段类型, 合并函数]` 的字段会把「当前值」和「本次更新值」交给 reducer。下面同时演示覆盖、列表追加和集合去重。

```python
from operator import add, or_
from typing import Annotated, TypedDict

from langgraph.graph import END, START, StateGraph


class TicketState(TypedDict):
    ticket_id: str
    # 普通字段采用默认更新规则，每次写入会替换已有值。
    status: str
    # Annotated 把字段与 Reducer 绑定起来。add 在这里执行列表拼接。
    logs: Annotated[list[str], add]
    # or_ 执行已有标签 | 本次新增标签，重复元素在集合并集中自动去重。
    tags: Annotated[set[str], or_]


def classify(state: TicketState) -> dict[str, str | list[str] | set[str]]:
    # 只返回要更新的字段。logs 填这次新增的记录，历史记录由 Reducer 合并。
    return {
        "status": "classified",
        "logs": [f"已分类 {state['ticket_id']}"],
        "tags": {"python", "langgraph"},
    }


def review(state: TicketState) -> dict[str, str | list[str]]:
    # 复核读取上一步提交的 classified。返回后，status 更新为 reviewed，tags 保留已有值。
    return {
        "status": "reviewed",
        "logs": [f"复核状态 {state['status']}"],
    }


if __name__ == "__main__":
    # PyCharm 对这里的 TypedDict Schema 和节点协议会误报类型不匹配。
    builder = StateGraph(TicketState)
    builder.add_node("classify", classify)
    builder.add_node("review", review)
    builder.add_edge(START, "classify")
    builder.add_edge("classify", "review")
    builder.add_edge("review", END)
    graph = builder.compile()

    # ticket_id 未出现在节点更新里，运行时会保留初始值。
    initial_state: TicketState = {
        "ticket_id": "T-001",
        "status": "new",
        "logs": ["已接收"],
        "tags": {"python"},
    }
    print("初始状态", initial_state)
    print("最终状态", graph.invoke(initial_state))
```

```text
初始状态 {'ticket_id': 'T-001', 'status': 'new', 'logs': ['已接收'], 'tags': {'python'}}
最终状态 {'ticket_id': 'T-001', 'status': 'reviewed', 'logs': ['已接收', '已分类 T-001', '复核状态 classified'], 'tags': {'python', 'langgraph'}}
```

`add` 在 `logs` 上执行列表拼接。`or_` 在 `tags` 上执行集合并集，重复的标签会合并，显示顺序可能变化。要保留标签的首次出现顺序，可以用列表并自定义 reducer，例如 `list(dict.fromkeys(current + update))`。节点只写本次新增的日志或标签，合并由框架完成。

| 字段写法 | 合并规则 | 适用场景 |
| --- | --- | --- |
| `status: str` | 普通字段，单次写入时新值覆盖旧值。 | 工单状态、最新结果 |
| `logs: Annotated[list[str], add]` | 拼接列表，保留已有元素和重复项。 | 执行日志、并行任务结果 |
| `total: Annotated[int, add]` | 把本次增量加到累计值上。 | 计数、分批累加 |
| `tags: Annotated[set[str], or_]` | 取集合并集，同一个元素只保留一次。 | 去重标签、已处理的 ID |
| `attrs: Annotated[dict[str, str], or_]` | 浅合并字典。同名键采用本次更新的值。 | 合并不同节点生成的属性 |
| `messages: Annotated[list[AnyMessage], add_messages]` | 新 ID 追加消息，已有 ID 替换原消息。 | 保存对话历史，修订已有消息 |
| `best: Annotated[int, keep_max]` | 自定义 `keep_max(current, update)`，返回 `max(current, update)`。 | 累积非负评分的最高值 |

`add` 和 `or_` 来自 `operator`，`add_messages` 来自 `langgraph.graph.message`。也可以直接继承 `MessagesState`，它已配置好 `messages` 的 reducer。

当两个并行节点在同一超步都更新一个字段，给它声明能处理并行写入的 reducer，例如把各节点的局部结果追加到列表。若确实需要把已经累积的列表整体替换，可以在更新中使用 `Overwrite(new_value)`；后续普通更新仍会走 reducer。

### Functional API

把本章开头的文本处理改成普通 Python 控制流。入口先等待 `trim` 的结果，再把它交给 `uppercase`。

【原始文本】→【trim 去掉空白】→【uppercase 转成大写】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-functional-entrypoint.png" alt="Functional API 的 process_text 入口拓扑">
</p>

```python
from langgraph.func import entrypoint, task


# @task 把普通函数标记为工作流中的任务，每个任务都接收自己的输入并返回结果。
@task
def trim(text: str) -> str:
    return text.strip()


@task
def uppercase(text: str) -> str:
    return text.upper()


# @entrypoint() 将这个函数包装成可通过 invoke() 运行的工作流入口。
@entrypoint()
def process_text(text: str) -> str:
    # 调用任务得到一个 Future。result() 等到修剪完成，取出中间文本。
    trimmed_text = trim(text).result()
    # 用 Python 的参数和返回值连接两个步骤，把上一步输出交给 uppercase。
    return uppercase(trimmed_text).result()


if __name__ == "__main__":
    # 入口直接接收 str，工作流的最终返回值也是 str。
    print(process_text.invoke("  LangGraph  "))
```

```text
LANGGRAPH
```

`@entrypoint` 声明工作流入口，`@task` 声明任务。调用任务后用 `.result()` 获取结果。任务顺序由 Python 代码决定，所以入口拓扑图只显示 `process_text`。本篇后续的复杂分支和共享状态示例继续使用 `StateGraph` 的显式节点与边。 [Functional API](https://docs.langchain.com/oss/python/langgraph/functional-api)

## 二、控制流

### 边与超步

以并行计算为例，把同一个数字交给两个节点，收齐结果后再求和。

```text
【输入 5】→【同时计算 5 × 2 和 5 × 3】→【汇总 10 + 15 = 25】
```

一轮图调度叫一个**超步**。两个计算节点处在同一超步，都读取本轮开始时的状态。它们分别返回 `[10]` 和 `[15]`，列表 reducer 在本轮结束时收集两份结果。汇总节点在下一超步才会读到 `[10, 15]`。 [LangGraph 超步](https://docs.langchain.com/oss/python/langgraph/graph-api#super-steps)

| 写法 | 什么时候执行 |
| --- | --- |
| `add_edge("a", "b")` | `a` 完成后调度 `b`，路径固定。 |
| `add_conditional_edges("a", route, mapping)` | `a` 完成后根据状态执行 `route`，再按映射选择后续节点。 |
| `add_edge(["a", "b"], "join")` | 等 `a`、`b` 都完成后再调度 `join`。 |
| `add_node("finish", fn, defer=True)` | `finish` 被触发后，等图中其他待执行工作完成再运行。 |

### 静态扇入

以两条长短不同的分支为例，短分支直接返回结果，长分支多做一步准备，最后都连到 `summarize`。上游节点在建图时已经确定，所以叫**静态扇入**。

```text
【启动两条分支】→【短分支直接产出，长分支先准备】→【汇总】
```

<p style="text-align: center;">
  <img src="/img/ai/langgraph-static-fan-in.png" alt="短分支与长分支汇入同一个汇总节点">
</p>

```python
from operator import add
from typing import Annotated, TypedDict

from langchain_core.runnables import RunnableConfig
from langgraph.graph import END, START, StateGraph


class BranchState(TypedDict):
    # 收集各分支提交的结果和每次汇总的快照。
    results: Annotated[list[str], add]
    summaries: Annotated[list[list[str]], add]


def short_branch(state: BranchState) -> dict[str, list[str]]:
    return {"results": ["short"]}


def prepare_long_branch(state: BranchState) -> None:
    # 加一个中间节点，让长分支比短分支晚一个超步到达汇总点。
    print("长分支准备完成")


def long_branch(state: BranchState) -> dict[str, list[str]]:
    return {"results": ["long"]}


def summarize(state: BranchState, config: RunnableConfig) -> dict[str, list[list[str]]]:
    # config 由 LangGraph 注入。并行节点可能属于同一个 langgraph_step。
    step = config.get("metadata", {}).get("langgraph_step")
    # 排序只用于打印快照，原始 results 仍按提交顺序累积。
    snapshot = sorted(state["results"])
    print(f"超步 {step}，汇总节点读到 {snapshot}")
    return {"summaries": [snapshot]}


if __name__ == "__main__":
    for wait_for_both in (True, False):
        builder = StateGraph(BranchState)
        builder.add_node("short_branch", short_branch)
        builder.add_node("prepare_long_branch", prepare_long_branch)
        builder.add_node("long_branch", long_branch)
        builder.add_node("summarize", summarize)

        # 两条边从 START 出发，短分支和长分支的准备节点在同一个超步启动。
        builder.add_edge(START, "short_branch")
        builder.add_edge(START, "prepare_long_branch")
        builder.add_edge("prepare_long_branch", "long_branch")

        if wait_for_both:
            # 列表起点表示等这两个节点都完成后，再调度下游一次。
            builder.add_edge(["short_branch", "long_branch"], "summarize")
        else:
            # 上游在不同超步完成时，两条独立边可以各触发一次汇总。
            builder.add_edge("short_branch", "summarize")
            builder.add_edge("long_branch", "summarize")

        builder.add_edge("summarize", END)
        graph = builder.compile()
        print("等待全部分支" if wait_for_both else "分别触发")
        result = graph.invoke({"results": [], "summaries": []})
        print("汇总记录", result["summaries"])
```

```text
等待全部分支
长分支准备完成
超步 3，汇总节点读到 ['long', 'short']
汇总记录 [['long', 'short']]
分别触发
长分支准备完成
超步 2，汇总节点读到 ['short']
超步 3，汇总节点读到 ['long', 'short']
汇总记录 [['short'], ['long', 'short']]
```

| 连边写法 | 汇总何时触发 | 本例输出 |
| --- | --- | --- |
| `add_edge(["short_branch", "long_branch"], "summarize")` | 两边都完成后再汇总。 | 第 3 超步读到 `['long', 'short']`。 |
| 两个分支各写一条 `add_edge(..., "summarize")` | 本例两个分支在不同超步完成，各触发一次汇总。 | 第 2 超步读到 `['short']`，第 3 超步读到 `['long', 'short']`。 |

State 里的 `results` 按提交先后累积为 `['short', 'long']`。汇总时用了 `sorted()`，因此打印快照的顺序是 `['long', 'short']`。两种连边方式画出来的拓扑相同，汇总次数和时机可以从超步日志里看出来。 [LangGraph add_edge](https://reference.langchain.com/python/langgraph/graph/state/StateGraph/add_edge)

### 延迟收尾

以汇总任务审计为例。短分支完成后触发审计，长分支还需要再执行一步。先按普通节点执行审计，再开启 `defer=True`，对照两次能读到的结果。

【短任务触发 audit】→【长任务继续完成】→【延迟的 audit 读取全部已提交结果】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-deferred-audit.png" alt="短任务触发审计与长任务并行的 LangGraph 拓扑">
</p>

```python
from operator import add
from typing import Annotated, NotRequired, TypedDict

from langgraph.graph import END, START, StateGraph


class AuditState(TypedDict):
    completed: Annotated[list[str], add]
    audited: NotRequired[list[str]]


def quick_task(state: AuditState) -> dict[str, list[str]]:
    return {"completed": ["quick"]}


def prepare_long_task(state: AuditState) -> None:
    print("长任务的准备步骤结束")


def finish_long_task(state: AuditState) -> dict[str, list[str]]:
    return {"completed": ["long"]}


def audit(state: AuditState) -> dict[str, list[str]]:
    # 审计读的是本超步开始时已经提交的结果。
    return {"audited": sorted(state["completed"])}


if __name__ == "__main__":
    for defer_audit in (False, True):
        builder = StateGraph(AuditState)
        builder.add_node("quick_task", quick_task)
        builder.add_node("prepare_long_task", prepare_long_task)
        builder.add_node("finish_long_task", finish_long_task)
        builder.add_node("audit", audit, defer=defer_audit)

        builder.add_edge(START, "quick_task")
        builder.add_edge(START, "prepare_long_task")
        builder.add_edge("prepare_long_task", "finish_long_task")
        # 只有 quick_task 触发 audit。defer=True 会延后这个已触发任务的执行。
        builder.add_edge("quick_task", "audit")
        builder.add_edge("finish_long_task", END)
        builder.add_edge("audit", END)

        # 普通 audit 与 finish_long_task 同超步，后者的更新尚未提交。
        graph = builder.compile()
        result = graph.invoke({"completed": []})
        print(f"defer={defer_audit} → 审计读到 {result['audited']}")
```

```text
长任务的准备步骤结束
defer=False → 审计读到 ['quick']
长任务的准备步骤结束
defer=True → 审计读到 ['long', 'quick']
```

普通 `audit` 与 `finish_long_task` 在同一超步，因此当时的 State 只有 `quick`。延迟审计也是由 `quick_task` 的边触发，启用 `defer=True` 后等其他待执行工作结束再运行，这时可以看到 `long` 和 `quick`。如果要明确等指定的两个上游完成，仍可用 `add_edge([上游 A, 上游 B], 汇总节点)` 表达这个依赖。 [LangGraph 节点参考](https://reference.langchain.com/python/langgraph/graph/state/StateGraph/add_node)

### 动态分发

以多段文本统计词频为例，输入有三段就派三份任务，有一段就派一份。

```text
【输入多段文本】→【每段生成一个 Send】→【各自统计词频】→【合并总词频】
```

<p style="text-align: center;">
  <img src="/img/ai/langgraph-send-map-reduce.png" alt="动态分发词频任务后汇总，空输入可直接走汇总">
</p>

```python
from collections import Counter
from operator import add
from typing import Annotated, Literal, NotRequired, TypedDict

from langgraph.graph import END, START, StateGraph
from langgraph.types import Send


class WordCountState(TypedDict):
    paragraphs: list[str]
    partial_counts: Annotated[list[dict[str, int]], add]
    word_counts: NotRequired[dict[str, int]]


class MapperInput(TypedDict):
    # 每个 Send 只把自己的段落传给工作节点。
    paragraph: str


def dispatch(state: WordCountState) -> list[Send] | Literal["merge_counts"]:
    if not state["paragraphs"]:
        # 零个任务时直接调度汇总节点，所以调用方仍能收到 word_counts。
        return "merge_counts"

    # count_words 只注册一次。一个 Send 对应一次运行，每次收到自己的 paragraph。
    return [Send("count_words", {"paragraph": text}) for text in state["paragraphs"]]


def count_words(state: MapperInput) -> dict[str, list[dict[str, int]]]:
    paragraph = state["paragraph"]
    counts = dict(Counter(paragraph.lower().split()))
    print(f"Map {paragraph!r} → {counts}")
    # 这些字典先通过列表的 add reducer 收集到 partial_counts。
    return {"partial_counts": [counts]}


def merge_counts(state: WordCountState) -> dict[str, dict[str, int]]:
    # 汇总节点在下一超步读取全部局部词频，再按单词把频次相加。
    total: Counter[str] = Counter()
    for counts in state["partial_counts"]:
        total.update(counts)
    return {"word_counts": dict(sorted(total.items()))}


if __name__ == "__main__":
    builder = StateGraph(WordCountState)
    builder.add_node("count_words", count_words)
    builder.add_node("merge_counts", merge_counts)
    # 直接从 START 根据输入选择入口，任务数量由 paragraphs 的长度决定。
    builder.add_conditional_edges(START, dispatch, ["count_words", "merge_counts"])
    # 并行 Map 的更新合并后，下一超步执行 Reduce。
    builder.add_edge("count_words", "merge_counts")
    builder.add_edge("merge_counts", END)
    graph = builder.compile()

    for paragraphs in (["apple pear", "Apple banana", "apple"], ["pear pear"], []):
        result = graph.invoke({"paragraphs": paragraphs, "partial_counts": []})
        print(f"{len(paragraphs)} 段文本 → {result['word_counts']}")
```

```text
Map 'apple pear' → {'apple': 1, 'pear': 1}
Map 'Apple banana' → {'apple': 1, 'banana': 1}
Map 'apple' → {'apple': 1}
3 段文本 → {'apple': 3, 'banana': 1, 'pear': 1}
Map 'pear pear' → {'pear': 2}
1 段文本 → {'pear': 2}
0 段文本 → {}
```

图里只注册了一个 `count_words` 节点。一份 `Send("count_words", {"paragraph": text})` 对应这个节点的一次执行，`paragraph` 是**这次调用的局部输入**。工作节点通过返回 `{"partial_counts": [counts]}` 把结果提交给主图，`add` reducer 收集所有局部词频。输入是空列表时，入口直接调度 `merge_counts`，返回空字典。 [Send 文档](https://reference.langchain.com/python/langgraph/types/Send)

### Command 路由

以库存检查为例，库存是 3 件。订单买 2 件可以发货，买 5 件则要记录缺 2 件，再进入补货分支。

```text
【收到订单】→【计算缺货数量】→【库存充足，立即发货】
                           └→【库存不足，等待补货】
```

<p style="text-align: center;">
  <img src="/img/ai/langgraph-command-routing.png" alt="检查库存后走发货或等待补货分支">
</p>

```python
from typing import Literal, NotRequired, TypedDict

from langgraph.graph import END, START, StateGraph
from langgraph.types import Command


class OrderState(TypedDict):
    quantity: int
    stock: int
    # shortage 在检查库存后才写入，result 由实际执行的分支填写。
    shortage: NotRequired[int]
    result: NotRequired[str]


def check_stock(state: OrderState) -> Command[Literal["ship", "wait_for_stock"]]:
    shortage = max(0, state["quantity"] - state["stock"])
    # update 写回共享状态，goto 指定本次运行的目标节点。
    # Command 的 Literal 参数列出可能的目标，也让图结构能够展示这两条路径。
    return Command(
        update={"shortage": shortage},
        goto="wait_for_stock" if shortage else "ship",
    )


def ship(state: OrderState) -> dict[str, str]:
    return {"result": f"立即发货 {state['quantity']} 件"}


def wait_for_stock(state: OrderState) -> dict[str, str]:
    # 下游节点会读到 check_stock 在 Command.update 里写入的 shortage。
    return {"result": f"还缺 {state['shortage']} 件，等待补货"}


if __name__ == "__main__":
    builder = StateGraph(OrderState)
    builder.add_node("check_stock", check_stock)
    builder.add_node("ship", ship)
    builder.add_node("wait_for_stock", wait_for_stock)
    builder.add_edge(START, "check_stock")
    # check_stock 的两条分支由 Command.goto 调度，只单独声明各分支的终点。
    builder.add_edge("ship", END)
    builder.add_edge("wait_for_stock", END)
    graph = builder.compile()

    for quantity in (2, 3, 5):
        result = graph.invoke({"quantity": quantity, "stock": 3})
        print(f"订购 {quantity} 件 → {result['result']}")
```

```text
订购 2 件 → 立即发货 2 件
订购 3 件 → 立即发货 3 件
订购 5 件 → 还缺 2 件，等待补货
```

| 写法 | 传给 LangGraph 什么 |
| --- | --- |
| `Command(update={"shortage": 2}, goto="wait_for_stock")` | 更新共享 State，再调度补货节点。补货节点从 State 读取 `shortage`。 |
| `Send("count_words", {"paragraph": text})` | 调度一次词频任务，并传入这次调用自己的 `paragraph`。 |
| `Command(update=..., goto=[Send(...), Send(...)])` | 写入共享状态的同时派发多份有独立输入的任务。 |

`Command.goto` 负责本例中 `check_stock` 的路由。给同一节点添加普通出边时，那些边也会执行。 [Command 文档](https://reference.langchain.com/python/langgraph/types/Command)

### 超步限制

以循环计数为例，每轮让同一个节点加 1，并在条件边判断是否继续。一次运行最多推进 5 个超步。

```text
【从 0 开始】→【本轮加 1】→【判断继续计数或结束】
```

<p style="text-align: center;">
  <img src="/img/ai/langgraph-recursion-limit.png" alt="计数节点可循环执行或结束">
</p>

```python
from typing import Literal, TypedDict

from langchain_core.runnables import RunnableConfig
from langgraph.errors import GraphRecursionError
from langgraph.graph import END, START, StateGraph
from langgraph.managed import RemainingSteps


class LoopState(TypedDict):
    iterations: int
    stop_early: bool
    remaining_steps: RemainingSteps


def count_iteration(state: LoopState, config: RunnableConfig) -> dict[str, int]:
    # 超步编号来自运行时元数据，剩余步数由 RemainingSteps 自动注入。
    step = config.get("metadata", {}).get("langgraph_step")
    print(f"  超步 {step}，剩余 {state['remaining_steps']}")
    return {"iterations": state["iterations"] + 1}


def continue_or_stop(state: LoopState) -> Literal["count_iteration", "__end__"]:
    # 主动退出时保留两步余量。这里的预算按超步计数，同一轮可以运行多个节点。
    if state["stop_early"] and state["remaining_steps"] <= 2:
        return END
    return "count_iteration"


if __name__ == "__main__":
    builder = StateGraph(LoopState)
    builder.add_node("count_iteration", count_iteration)
    builder.add_edge(START, "count_iteration")
    # 每轮计数后根据剩余预算决定回到计数节点，还是走到 END。
    builder.add_conditional_edges("count_iteration", continue_or_stop)
    graph = builder.compile()

    # recursion_limit 是 config 的顶层键。这里最多允许执行 5 个超步。
    config: RunnableConfig = {"recursion_limit": 5}
    for stop_early in (True, False):
        print("主动退出" if stop_early else "依赖运行时限制")
        try:
            result = graph.invoke({"iterations": 0, "stop_early": stop_early}, config=config)
            print("  正常结束，执行轮次", result["iterations"])
        except GraphRecursionError:
            print("  捕获 GraphRecursionError")
```

```text
主动退出
  超步 1，剩余 4
  超步 2，剩余 3
  超步 3，剩余 2
  正常结束，执行轮次 3
依赖运行时限制
  超步 1，剩余 4
  超步 2，剩余 3
  超步 3，剩余 2
  超步 4，剩余 1
  超步 5，剩余 0
  捕获 GraphRecursionError
```

这里每轮只有一个 `count_iteration`，所以 5 个超步最多执行 5 次计数。有多个节点并行时，它们可以共享同一个超步。主动退出模式在第 3 超步发现 `remaining_steps=2`，于是走 `END`。另一种模式在第 5 超步后还要求继续，触发 `GraphRecursionError`。如果最后一轮已经走到 `END`，图可以在预算用完时正常返回。 [LangGraph 超步限制](https://docs.langchain.com/oss/python/langgraph/graph-api#recursion-limit)

## 三、节点策略

### 节点重试

以读取远端数据为例，连接暂时失效时，按策略等待并再试几次。业务参数填错时，直接报错。

```text
【读取数据】→【连接失败】→【按策略重试】→【成功返回或次数耗尽】
```

<p style="text-align: center;">
  <img src="/img/ai/langgraph-fetch-data.png" alt="读取数据节点的流程图">
</p>

```python
from typing import NotRequired, TypedDict

from langgraph.graph import END, START, StateGraph
from langgraph.runtime import Runtime
from langgraph.types import RetryPolicy


class FetchState(TypedDict):
    failures_before_success: int
    result: NotRequired[str]


def fetch_data(state: FetchState, runtime: Runtime) -> dict[str, str]:
    # 尝试次数由 LangGraph 管理，从 1 开始。重试会用节点原有输入重新执行。
    info = runtime.execution_info
    assert info is not None
    attempt = info.node_attempt
    print(f"  第 {attempt} 次尝试")

    failures = state["failures_before_success"]
    if failures < 0:
        raise ValueError("故障次数必须大于或等于 0")
    if attempt <= failures:
        raise ConnectionError("模拟临时连接故障")
    return {"result": f"第 {attempt} 次读取成功"}


if __name__ == "__main__":
    # max_attempts 包含首次执行。重试间隔从 0.01 秒起翻倍，封顶 0.02 秒。
    # 关闭随机抖动，让演示的退避间隔保持固定。retry_on 只包含本例的临时故障。
    policy = RetryPolicy(
        max_attempts=3,
        initial_interval=0.01,
        backoff_factor=2.0,
        max_interval=0.02,
        jitter=False,
        retry_on=ConnectionError,
    )
    builder = StateGraph(FetchState)
    # 策略绑定到节点。重试时从 fetch_data 的函数开头重新执行。
    builder.add_node("fetch_data", fetch_data, retry_policy=policy)
    builder.add_edge(START, "fetch_data")
    builder.add_edge("fetch_data", END)
    graph = builder.compile()

    for failures in (0, 2, 4, -1):
        print(f"配置故障次数 {failures}")
        try:
            result = graph.invoke({"failures_before_success": failures})
            print(" ", result["result"])
        except ConnectionError as error:
            print(f"  重试耗尽，{error}")
        except ValueError as error:
            print(f"  输入错误，{error}")
```

```text
配置故障次数 0
  第 1 次尝试
  第 1 次读取成功
配置故障次数 2
  第 1 次尝试
  第 2 次尝试
  第 3 次尝试
  第 3 次读取成功
配置故障次数 4
  第 1 次尝试
  第 2 次尝试
  第 3 次尝试
  重试耗尽，模拟临时连接故障
配置故障次数 -1
  第 1 次尝试
  输入错误，故障次数必须大于或等于 0
```

| 选项 | 本例设置 | 作用 |
| --- | --- | --- |
| `max_attempts` | `3` | 最多尝试三次，包含首次执行。 |
| `retry_on` | `ConnectionError` | 连接异常可重试。 |
| `initial_interval`、`backoff_factor`、`max_interval` | `0.01` 秒、`2.0`、`0.02` 秒 | 两次重试分别等待 0.01 秒、0.02 秒。 |
| `jitter` | `False` | 关闭随机抖动，方便观察固定间隔。 |

`runtime.execution_info.node_attempt` 从 1 开始。模拟失败两次时，第 3 次成功。模拟失败四次时，策略在第 3 次后用完预算。重试的单位是**整个节点**，节点里的写库、发消息也可能再次执行。涉及这些动作时，可以采用幂等写入，后面会用库存预留解释。 [LangGraph 节点重试](https://docs.langchain.com/oss/python/langgraph/fault-tolerance#retries)

### 节点超时

以异步读取数据为例，正常请求会立即返回。为了观察超时，让另一次请求一直等待一个不会到来的事件。这个例子与上一节有相同的节点拓扑，超时发生的原因要看代码和日志。

```text
【发起异步读取】→【正常返回，或一直等待】→【达到时限时取消尝试】
```

<p style="text-align: center;">
  <img src="/img/ai/langgraph-fetch-data.png" alt="执行异步读取节点的流程图">
</p>

```python
import asyncio
from typing import NotRequired, TypedDict

from langgraph.errors import NodeTimeoutError
from langgraph.graph import END, START, StateGraph
from langgraph.types import TimeoutPolicy


class FetchState(TypedDict):
    block: bool
    result: NotRequired[str]


async def fetch_data(state: FetchState) -> dict[str, str]:
    if state["block"]:
        # 用永远不会收到信号的异步等待模拟卡住，LangGraph 会在到期时取消本次尝试。
        await asyncio.Event().wait()
    return {"result": "读取完成"}


async def main() -> None:
    policies = (
        # run_timeout 从本次尝试开始计时，节点有进展也不会延长它。
        ("运行时限", TimeoutPolicy(run_timeout=0.1)),
        # idle_timeout 会随节点进展刷新。本例阻塞时没有任何进展信号。
        ("空闲时限", TimeoutPolicy(idle_timeout=0.1)),
    )
    for label, policy in policies:
        builder = StateGraph(FetchState)
        # 每次循环只给读取节点装一种超时策略，分别观察两种错误类型。
        builder.add_node("fetch_data", fetch_data, timeout=policy)
        builder.add_edge(START, "fetch_data")
        builder.add_edge("fetch_data", END)
        graph = builder.compile()

        # 节点超时适用于异步节点，所以从 ainvoke() 运行这个图。
        result = await graph.ainvoke({"block": False})
        print(f"{label} / 正常路径 → {result['result']}")
        try:
            await graph.ainvoke({"block": True})
        except NodeTimeoutError as error:
            # kind 和 node 直接指出什么限制到期，以及哪个节点被取消。
            print(f"{label} / 捕获 NodeTimeoutError，kind={error.kind}，节点 {error.node}")


if __name__ == "__main__":
    asyncio.run(main())
```

```text
运行时限 / 正常路径 → 读取完成
运行时限 / 捕获 NodeTimeoutError，kind=run，节点 fetch_data
空闲时限 / 正常路径 → 读取完成
空闲时限 / 捕获 NodeTimeoutError，kind=idle，节点 fetch_data
```

| 配置 | 怎么计时 | 超时结果 |
| --- | --- | --- |
| `run_timeout` | 从本次尝试开始累加总耗时。节点有进展也按总时长判断。 | `kind=run` |
| `idle_timeout` | 计算连续多久没有进展。收到进展信号会重新计时。 | `kind=idle` |

两种策略都设置 0.1 秒，阻塞路径没有进展，所以都能观察到超时。在异步图里，`NodeTimeoutError` 还会按节点的重试和错误处理配置交给后续机制处理。 [LangGraph 节点超时](https://docs.langchain.com/oss/python/langgraph/fault-tolerance#timeouts)

### 失败兜底

以读取配置为例，远端正常时取值 50。连接异常尝试两次仍失败时，错误处理函数记录失败原因，再把流程交给本地配置节点，得到默认值 20。

```text
【读取远端配置】→【读取成功】→【发布远端值 50】
              └→【重试耗尽】→【读取本地值 20】→【发布】
```

<p style="text-align: center;">
  <img src="/img/ai/langgraph-error-handler.png" alt="读取成功后发布配置，重试耗尽后读取默认配置再发布">
</p>

```python
from typing import Literal, NotRequired, TypedDict

from langgraph.errors import NodeError
from langgraph.graph import END, START, StateGraph
from langgraph.runtime import Runtime
from langgraph.types import Command, RetryPolicy


class ConfigState(TypedDict):
    simulate_failure: bool
    limit: NotRequired[int]
    source: NotRequired[str]
    error_note: NotRequired[str]
    result: NotRequired[str]


def fetch_config(state: ConfigState, runtime: Runtime) -> Command[Literal["publish_config"]]:
    info = runtime.execution_info
    assert info is not None
    print(f"  读取远端配置，第 {info.node_attempt} 次尝试")

    if state["simulate_failure"]:
        raise ConnectionError("模拟配置服务不可达")
    return Command(update={"limit": 50, "source": "远端"}, goto="publish_config")


def handle_fetch_error(state: ConfigState, error: NodeError) -> Command[Literal["use_defaults"]]:
    # NodeError 由运行时提供，包含失败节点名及原始异常。此处记录原因并改走兜底节点。
    note = f"{error.node} → {type(error.error).__name__}"
    print("  执行错误处理", note)
    return Command(update={"error_note": note}, goto="use_defaults")


def use_defaults(state: ConfigState) -> dict[str, int | str]:
    # 错误处理函数跳到这里后，再把本地默认值写回 State。
    return {"limit": 20, "source": "本地默认值"}


def publish_config(state: ConfigState) -> dict[str, str]:
    return {"result": f"来源 {state['source']}，配置值 {state['limit']}"}


if __name__ == "__main__":
    builder = StateGraph(ConfigState)
    builder.add_node(
        "fetch_config",
        fetch_config,
        retry_policy=RetryPolicy(
            max_attempts=2, initial_interval=0.01, jitter=False, retry_on=ConnectionError
        ),
        # 可重试的连接异常要等两次尝试都失败，才进入这个节点的错误处理函数。
        error_handler=handle_fetch_error,
        # 声明静态拓扑中可显示的两个去向。运行时仍由各自返回的 Command 调度。
        destinations={"publish_config": "读取成功", "use_defaults": "重试耗尽"},
    )
    builder.add_node("use_defaults", use_defaults)
    builder.add_node("publish_config", publish_config)
    builder.add_edge(START, "fetch_config")
    builder.add_edge("use_defaults", "publish_config")
    builder.add_edge("publish_config", END)
    graph = builder.compile()

    for simulate_failure in (False, True):
        print("模拟连续故障" if simulate_failure else "模拟读取成功")
        result = graph.invoke({"simulate_failure": simulate_failure})
        print(" ", result["result"])
```

```text
模拟读取成功
  读取远端配置，第 1 次尝试
  来源 远端，配置值 50
模拟连续故障
  读取远端配置，第 1 次尝试
  读取远端配置，第 2 次尝试
  执行错误处理 fetch_config → ConnectionError
  来源 本地默认值，配置值 20
```

`error_handler` 接收 `NodeError`，可以查看失败节点名和异常。这个处理函数返回 `Command(goto="use_defaults")`，把异常转成一条明确的业务路径。图里 `destinations` 的文字用于显示成功和兜底去向，右上角的 `__error_handler__fetch_config` 是 LangGraph 自动生成的处理节点。 [LangGraph 错误处理](https://docs.langchain.com/oss/python/langgraph/fault-tolerance#error-handling)

模型 fallback 也可以按需要放在两层。

| 放在哪里 | 怎么配置 |
| --- | --- |
| 图的节点层 | 主模型节点使用 `RetryPolicy`，重试耗尽后由 `error_handler` 返回 `Command(goto="backup_model")`。 |
| 一次模型调用内 | 使用 LangChain 的 `primary.with_fallbacks([backup])`，主模型调用遇到可处理的异常后切到备用模型。 |

[LangChain with_fallbacks](https://reference.langchain.com/python/langchain-core/runnables/base/Runnable/with_fallbacks)

### 节点缓存

以统计词数为例，输入有文本和请求 ID。词数只由文本决定，所以同一份文本即使换了请求 ID，也能复用结果。

```text
【收到文本】→【根据 text 生成缓存键】→【命中时复用词数，未命中时执行统计】
```

<p style="text-align: center;">
  <img src="/img/ai/langgraph-node-cache.png" alt="执行词数统计节点的流程图">
</p>

```python
from time import sleep
from typing import NotRequired, TypedDict

from langgraph.cache.memory import InMemoryCache
from langgraph.graph import END, START, StateGraph
from langgraph.types import CachePolicy


TTL_SECONDS = 2


class TextState(TypedDict):
    text: str
    request_id: str
    word_count: NotRequired[int]


def text_key(state: TextState) -> str:
    # 词数只取决于 text，所以不同 request_id 可以共享同一条缓存。
    # get_graph() 会用空状态准备节点。repr 区分缺失的 None 和任意有效字符串。
    return repr(state.get("text"))


def count_words(state: TextState) -> dict[str, int]:
    # 命中缓存时框架直接复用上一次的返回值，这行日志只在节点实际执行时出现。
    print(f"  节点实际执行，请求 {state['request_id']}")
    return {"word_count": len(state["text"].split())}


if __name__ == "__main__":
    builder = StateGraph(TextState)
    # cache_policy 指定节点的缓存键和有效期，ttl 的单位是秒。
    builder.add_node(
        "count_words", count_words, cache_policy=CachePolicy(key_func=text_key, ttl=TTL_SECONDS)
    )
    builder.add_edge(START, "count_words")
    builder.add_edge("count_words", END)
    # compile(cache=...) 连接真正存放结果的后端。同一个图实例的几次调用共享这个内存缓存。
    graph = builder.compile(cache=InMemoryCache())

    samples = (
        ("首次计算", "learn langgraph", False),
        ("相同文本", "learn langgraph", False),
        ("不同文本", "learn langgraph control", False),
        ("等待过期后重算", "learn langgraph", True),
    )
    for index, (label, text, wait_for_expiration) in enumerate(samples, start=1):
        print(label)
        if wait_for_expiration:
            sleep(TTL_SECONDS + 0.1)
        result = graph.invoke({"text": text, "request_id": f"req-{index}"})
        print("  词数", result["word_count"])
```

```text
首次计算
  节点实际执行，请求 req-1
  词数 2
相同文本
  词数 2
不同文本
  节点实际执行，请求 req-3
  词数 3
等待过期后重算
  节点实际执行，请求 req-4
  词数 2
```

| 运行 | 查询缓存的结果 |
| --- | --- |
| `req-1`，首次处理 `learn langgraph` | 缓存未命中，执行节点并保存词数 2。 |
| `req-2`，请求 ID 改了，文本相同 | 命中同一个文本缓存，复用词数 2。 |
| `req-3`，文本换成 `learn langgraph control` | 生成另一个缓存键，执行节点并保存词数 3。 |
| `req-4`，换回原文并等到 TTL 过期 | 原缓存已过期，重新执行节点，得到词数 2。 |

`CachePolicy` 配置缓存键和有效期，`compile(cache=InMemoryCache())` 提供实际保存结果的后端。每次按键查找仍有效的历史结果。输入从 A 换到 B 后马上换回 A，只要 A 的缓存还有效，就可以复用。缓存命中时，框架用之前保存的节点更新继续驱动下游。 [LangGraph 节点缓存](https://docs.langchain.com/oss/python/langgraph/graph-api#node-caching)

### 默认策略

以两个读取节点为例，它们使用同一个「首次失败，第二次成功」的函数。给图设置默认策略后，一个节点沿用它，另一个节点指定只尝试一次。

```text
【输入模式】→【inherited：使用图的默认策略】→【第 2 次成功】
           └→【single_attempt：使用节点配置】→【第 1 次失败】
```

<p style="text-align: center;">
  <img src="/img/ai/langgraph-node-defaults.png" alt="两条路径分别采用默认重试策略和单次尝试策略">
</p>

```python
from typing import Literal, NotRequired, TypedDict

from langgraph.graph import END, START, StateGraph
from langgraph.runtime import Runtime
from langgraph.types import RetryPolicy


class SampleState(TypedDict):
    mode: Literal["inherited", "single_attempt"]
    attempts: NotRequired[int]


def select_entry(state: SampleState) -> Literal["inherited", "single_attempt"]:
    return state["mode"]


def fetch_on_second_attempt(state: SampleState, runtime: Runtime) -> dict[str, int]:
    # 两个分支使用同一个函数，行为差异只来自各自的重试策略。
    info = runtime.execution_info
    assert info is not None
    print(f"  {state['mode']} 第 {info.node_attempt} 次尝试")
    if info.node_attempt == 1:
        raise ConnectionError("模拟首次连接失败")
    return {"attempts": info.node_attempt}


if __name__ == "__main__":
    builder = StateGraph(SampleState)
    # 编译时会把默认策略应用到未显式传入 retry_policy 的普通节点。
    builder.set_node_defaults(
        retry_policy=RetryPolicy(
            max_attempts=2, initial_interval=0.01, jitter=False, retry_on=ConnectionError
        )
    )
    # inherited 在注册时省略 retry_policy，让它继承上面设置的默认策略。
    builder.add_node("inherited", fetch_on_second_attempt)
    builder.add_node(
        "single_attempt",
        fetch_on_second_attempt,
        # 节点的显式配置优先，max_attempts=1 表示只有首次尝试。
        retry_policy=RetryPolicy(max_attempts=1, retry_on=ConnectionError),
    )
    builder.add_conditional_edges(START, select_entry)
    builder.add_edge("inherited", END)
    builder.add_edge("single_attempt", END)
    graph = builder.compile()

    for mode in ("inherited", "single_attempt"):
        print(mode)
        try:
            result = graph.invoke({"mode": mode})
            print(f"  第 {result['attempts']} 次尝试成功")
        except ConnectionError as error:
            print(f"  捕获 ConnectionError，{error}")
```

```text
inherited
  inherited 第 1 次尝试
  inherited 第 2 次尝试
  第 2 次尝试成功
single_attempt
  single_attempt 第 1 次尝试
  捕获 ConnectionError，模拟首次连接失败
```

| 节点 | 生效的策略 | 结果 |
| --- | --- | --- |
| `inherited` | `set_node_defaults(retry_policy=...)`，最多尝试两次。 | 第一次失败后再试，第二次成功。 |
| `single_attempt` | `add_node(..., retry_policy=...)`，最多尝试一次。 | 首次失败后抛出异常。 |

`set_node_defaults()` 适合为一组普通业务节点统一配置重试、超时或错误处理。单个节点如果显式设置同一项策略，会优先使用它自己的配置。 [LangGraph 图的默认策略](https://docs.langchain.com/oss/python/langgraph/fault-tolerance#graph-defaults)

### 异常处理选型

| 场景 | 处理方式 |
| --- | --- |
| 上游返回 429 | 按服务限流规则等待再重试，例如参考响应里的 `Retry-After`。需要把该异常明确纳入 `retry_on` 的判断。 |
| 一次调用超时 | 用节点的 `timeout=TimeoutPolicy(...)` 限制尝试时长，根据异常类型判断是否重试。对可能已经写入外部系统的调用，重发时使用同一个业务幂等键。 |
| 请求参数校验失败 | 返回具体字段错误，等调用方更正数据。 |
| 主服务连续失败 | 尝试耗尽后，用 `error_handler` 走明确的降级路径，例如候补模型、默认值或转人工。 |

[LangGraph 容错](https://docs.langchain.com/oss/python/langgraph/fault-tolerance) · [HTTP 429](https://www.rfc-editor.org/rfc/rfc6585#section-4)

## 四、持久化与记忆

### 存储分工

以客服助手为例。一个工单处理到一半，用户回来后还要接着处理。换一个工单时，助手也要能读到同一用户之前设置的通知偏好。这两类数据的读取范围不同。

| 要保存的数据 | 保存位置 | 怎么定位 |
| --- | --- | --- |
| 工单处理进度、图的 State、待执行节点 | `compile(checkpointer=...)` | 用 `thread_id` 找到工单线程，用 `checkpoint_id` 找到其中一次快照。 |
| 用户偏好、跨会话复用的事实 | `compile(store=...)` | 用用户命名空间和键读取。筛选和语义检索取决于 Store 后端。 |
| 产品页面上可分页的完整消息记录 | 应用自己的消息表 | 用业务会话 ID 和消息顺序查询。 |

State 保存节点之间传递的业务数据。`RunnableConfig` 提供 `thread_id` 等执行配置。`context=...` 提供本次调用所需的用户、租户或服务对象，节点通过 `Runtime[Context]` 读取。如果恢复后的节点仍需要这些上下文，调用时再传入。需要随检查点保存的业务字段可以写进 State。 [Checkpointer](https://docs.langchain.com/oss/python/langgraph/checkpointers) · [Store](https://docs.langchain.com/oss/python/langgraph/stores) · [Runtime Context](https://docs.langchain.com/oss/python/langgraph/graph-api#runtime-context)

### 线程记忆

以记住用户姓名为例。第一次在 `chat-A` 说「我叫小黄」，第二次只发「我是谁？」。再用 `chat-B` 问一次，观察历史按什么范围加载。

【用户消息】→【reply 读取当前线程的历史并生成回复】→【合并新回复】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-thread-memory.png" alt="读取线程历史并生成回复的 LangGraph 拓扑">
</p>

```python
from langchain_core.messages import AIMessage, HumanMessage
from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, MessagesState, StateGraph


def reply(state: MessagesState) -> dict[str, list[AIMessage]]:
    messages = state["messages"]
    current = messages[-1].text
    if current.startswith("我叫"):
        answer = f"记住了，你叫{current.removeprefix('我叫')}。"
    else:
        # 最新用户消息已合并到历史，向前查找用户在同一线程提供过的姓名。
        name = next(
            (
                message.text.removeprefix("我叫")
                for message in reversed(messages[:-1])
                if isinstance(message, HumanMessage) and message.text.startswith("我叫")
            ),
            None,
        )
        answer = f"你叫{name}。" if name else "这个线程里还没有记下姓名。"
    # MessagesState 按消息 ID 合并更新。新回复只需返回本次产生的消息。
    return {"messages": [AIMessage(content=answer)]}


if __name__ == "__main__":
    builder = StateGraph(MessagesState)
    builder.add_node("reply", reply)
    builder.add_edge(START, "reply")
    builder.add_edge("reply", END)
    graph = builder.compile(checkpointer=InMemorySaver())

    for thread_id, text in (("chat-A", "我叫小黄"), ("chat-A", "我是谁？"), ("chat-B", "我是谁？")):
        config: RunnableConfig = {"configurable": {"thread_id": thread_id}}
        # 每次只传新的用户消息，旧消息由 checkpointer 按 thread_id 加载。
        result = graph.invoke({"messages": [HumanMessage(content=text)]}, config=config)
        messages = result["messages"]
        print(f"线程 {thread_id} / {text} → {messages[-1].text}（共 {len(messages)} 条消息）")
```

```text
线程 chat-A / 我叫小黄 → 记住了，你叫小黄。（共 2 条消息）
线程 chat-A / 我是谁？ → 你叫小黄。（共 4 条消息）
线程 chat-B / 我是谁？ → 这个线程里还没有记下姓名。（共 2 条消息）
```

两次传入相同的 `thread_id` 时，图会读取旧 State，并用 `MessagesState` 自带的 `add_messages` 合并新消息。第二轮只需传一条新消息，结果里已经有两轮共四条消息。换用 `chat-B` 后，图从新线程开始。`InMemorySaver` 的记录保存在当前进程，进程重启后要接上旧线程，需要使用持久化后端。 [LangGraph 记忆管理](https://docs.langchain.com/oss/python/langgraph/add-memory)

### 检查点快照

以生成商品标签为例。先清理商品名，再生成标签。图结束后分别读取最新快照和清理完成时的快照，看 `values` 和 `next` 有什么变化。

【原始商品名】→【normalize 清理名称】→【format_label 生成标签】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-checkpoint-history.png" alt="清理商品名再生成标签的 LangGraph 拓扑">
</p>

`graph.get_state(config)` 返回一份 `StateSnapshot`。只传线程 ID 可以读取最新快照，带上检查点 ID 可以读取指定的历史快照。`get_state_history(config)` 按从新到旧的顺序返回历史。

| 字段 | 怎么读 |
| --- | --- |
| `values` | 这份快照已保存的业务状态。 |
| `next` | 从这份快照继续时待执行的节点名。动态中断时，暂停的节点可能也在这里，因为恢复会从该节点开头重跑。 |
| `config` | 定位这份快照的配置，通常含 `thread_id`、`checkpoint_ns` 和 `checkpoint_id`。 |
| `parent_config` | 父检查点的配置，可以沿它追溯执行历史。 |
| `tasks` | 待处理任务及其错误、中断等细节。 |

```python
from typing import NotRequired, TypedDict

from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph


class LabelState(TypedDict):
    name: str
    label: NotRequired[str]


def normalize(state: LabelState) -> dict[str, str]:
    return {"name": state["name"].strip().upper()}


def format_label(state: LabelState) -> dict[str, str]:
    return {"label": f"商品 {state['name']}"}


if __name__ == "__main__":
    builder = StateGraph(LabelState)
    builder.add_node("normalize", normalize)
    builder.add_node("format_label", format_label)
    builder.add_edge(START, "normalize")
    builder.add_edge("normalize", "format_label")
    builder.add_edge("format_label", END)
    graph = builder.compile(checkpointer=InMemorySaver())

    config: RunnableConfig = {"configurable": {"thread_id": "label-demo"}}
    graph.invoke({"name": "  apple  "}, config=config)

    # 只传 thread_id。图已经跑完，最新快照有标签，next 为空。
    latest = graph.get_state(config)
    print("最新快照", latest.values, "待执行", latest.next)

    # 按待执行节点找历史快照，定位 normalize 已完成、format_label 还没运行的位置。
    before_label = next(
        snapshot for snapshot in graph.get_state_history(config)
        if snapshot.next == ("format_label",)
    )

    # 快照的 config 自带 checkpoint_id，可用它精确读取这份历史状态。
    target = graph.get_state(before_label.config)
    print("标签生成前", target.values, "待执行", target.next)
    assert target.config == before_label.config
```

```text
最新快照 {'name': 'APPLE', 'label': '商品 APPLE'} 待执行 ()
标签生成前 {'name': 'APPLE'} 待执行 ('format_label',)
```

历史快照已经保存 `normalize` 写入的 `name='APPLE'`，所以它的 `next` 是 `('format_label',)`。最新快照已经保存标签，`next` 为空。并行时，完整快照在超步结束时保存。同一超步有节点失败时，已记录的成功节点输出可以在恢复时复用。 [LangGraph 检查点](https://docs.langchain.com/oss/python/langgraph/checkpointers)

### 写入时机

以数字处理为例。三个线程分别用 `sync`、`async` 和 `exit` 运行同一张图，对比正常结束后保存了哪些快照。

【输入 3】→【increment 加一得 4】→【double 翻倍得 8】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-durability.png" alt="先加一再翻倍的 LangGraph 拓扑">
</p>

| `durability` | 何时保存 | 对执行的影响 |
| --- | --- | --- |
| `async` | 默认模式。当前检查点的写入可以和下一超步并行。 | `graph.invoke()` 同样可以采用这个模式。进程异常终止可能丢失尚未写完的进度。 |
| `sync` | 当前检查点写完，再进入下一超步。 | 多一次等待，可以在进程故障后从已保存的检查点恢复。 |
| `exit` | 本次调用退出时保存，包括正常结束、中断和运行报错。 | 减少运行中的写入。进程在运行中崩溃可能丢失本次进度。 |

```python
from typing import TypedDict

from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph
from langgraph.types import Durability


class NumberState(TypedDict):
    number: int


def increment(state: NumberState) -> NumberState:
    return {"number": state["number"] + 1}


def double(state: NumberState) -> NumberState:
    return {"number": state["number"] * 2}


if __name__ == "__main__":
    builder = StateGraph(NumberState)
    builder.add_node("increment", increment)
    builder.add_node("double", double)
    builder.add_edge(START, "increment")
    builder.add_edge("increment", "double")
    builder.add_edge("double", END)
    graph = builder.compile(checkpointer=InMemorySaver())

    modes: tuple[Durability, ...] = ("sync", "async", "exit")
    for mode in modes:
        # 每种模式用新线程，避免历史记录互相混入。
        config: RunnableConfig = {"configurable": {"thread_id": mode}}
        # sync 等待当前检查点写完再进入下一超步，async 允许写入和下一超步并行。
        # exit 将保存推迟到本次运行退出。正常完成时只留下结束快照。
        result = graph.invoke({"number": 3}, config=config, durability=mode)
        history = list(graph.get_state_history(config))
        # 历史接口通常从最新到最旧返回。反转后便于看到值按 3 → 4 → 8 变化。
        values = [snapshot.values.get("number") for snapshot in reversed(history)]
        print(f"{mode} → 结果 {result['number']}，{len(history)} 条检查点，快照值 {values}")
```

```text
sync → 结果 8，4 条检查点，快照值 [None, 3, 4, 8]
async → 结果 8，4 条检查点，快照值 [None, 3, 4, 8]
exit → 结果 8，1 条检查点，快照值 [8]
```

三种模式都算出 `8`。`sync` 和 `async` 结束后都能找到中间的 `4`，区别在运行时是否等待写入。`exit` 的这次正常调用只新增了结束快照，线程之前已保存的历史仍可读。输出里的 `None` 对应输入尚未写入 `number` 的初始快照。这里用内存后端观察写入行为，跨进程恢复还需要持久化后端。 [持久化模式](https://docs.langchain.com/oss/python/langgraph/checkpointers#durability-modes)

### 失败续跑

以商品库存和报价并行查询为例。库存查询成功并保存，报价服务暂时不可用。恢复服务后沿用原线程继续，验证图会补跑哪一个节点。

【商品 SKU】→【查询库存 / 查询报价】→【报价失败】→【同线程续跑报价】→【汇总】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-resume-parallel-failure.png" alt="库存和报价并行查询后汇总的 LangGraph 拓扑">
</p>

```python
from collections.abc import Sequence
from dataclasses import dataclass
from threading import Event
from typing import NotRequired, TypedDict

from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph
from langgraph.runtime import Runtime


class ProductState(TypedDict):
    sku: str
    stock: NotRequired[int]
    price: NotRequired[int]
    summary: NotRequired[str]


@dataclass(frozen=True)
class DemoContext:
    quote_unavailable: bool
    stock_saved: Event


class StockCheckpointSaver(InMemorySaver):
    """在库存任务的写入实际保存后发出信号。"""

    def __init__(self, stock_saved: Event) -> None:
        super().__init__()
        self.stock_saved = stock_saved

    def put_writes(
        self, config: RunnableConfig, writes: Sequence[tuple[str, object]], task_id: str,
        task_path: str = "",
    ) -> None:
        super().put_writes(config, writes, task_id, task_path)
        if any(channel == "stock" for channel, _ in writes):
            self.stock_saved.set()


def read_stock(state: ProductState) -> dict[str, int]:
    print(f"执行库存查询 {state['sku']}")
    return {"stock": 8}


def read_price(state: ProductState, runtime: Runtime[DemoContext]) -> dict[str, int]:
    print(f"执行报价查询 {state['sku']}")
    # 故障开关由调用方传入本次的上下文，恢复时可用新的开关值。
    if runtime.context.quote_unavailable:
        # 先等同一超步的库存结果真正写入，稳定演示“一个成功、一个失败”的情况。
        if not runtime.context.stock_saved.wait(timeout=5):
            raise TimeoutError("演示未等到库存结果保存")
        raise ConnectionError("模拟报价服务不可用")
    return {"price": 19}


def summarize(state: ProductState) -> dict[str, str]:
    return {"summary": f"库存 {state['stock']} 件，单价 {state['price']} 元"}


if __name__ == "__main__":
    builder = StateGraph(ProductState, context_schema=DemoContext)
    builder.add_node("read_stock", read_stock)
    builder.add_node("read_price", read_price)
    builder.add_node("summarize", summarize)
    builder.add_edge(START, "read_stock")
    builder.add_edge(START, "read_price")
    builder.add_edge(["read_stock", "read_price"], "summarize")
    builder.add_edge("summarize", END)
    stock_saved = Event()
    graph = builder.compile(checkpointer=StockCheckpointSaver(stock_saved))
    config: RunnableConfig = {"configurable": {"thread_id": "failure-demo"}}

    try:
        graph.invoke(
            {"sku": "APPLE"},
            config=config,
            context=DemoContext(quote_unavailable=True, stock_saved=stock_saved),
            durability="sync",
        )
    except ConnectionError as error:
        print("首次运行失败", error)

    # 一个分支失败时，另一个成功任务的写入仍可作为 pending writes 保存在检查点后端。
    failed = graph.get_state(config)
    tasks = [(task.name, bool(task.error), task.result) for task in failed.tasks]
    print("检查点里的任务", tasks)

    # None 表示沿用线程的最新检查点；继续传初始输入会开启一轮新执行。
    result = graph.invoke(
        None,
        config=config,
        context=DemoContext(quote_unavailable=False, stock_saved=stock_saved),
        durability="sync",
    )
    print("恢复完成", result["summary"])
```

```text
执行报价查询 APPLE
执行库存查询 APPLE
首次运行失败 模拟报价服务不可用
检查点里的任务 [('read_stock', False, {'stock': 8}), ('read_price', True, None)]
执行报价查询 APPLE
恢复完成 库存 8 件，单价 19 元
```

库存日志只打印一次，报价日志打印两次。同一超步中，已保存的成功写入可以在续跑时复用。示例用 `Event` 等库存写入真正保存，使测试不受并行完成先后影响。恢复时重新传入了本次运行的 `context`，把报价服务恢复为可用。

| 要做什么 | 调用方式 |
| --- | --- |
| 同一线程开启一轮新输入 | `graph.invoke(input_state, config=config)` |
| 从最新检查点续跑未完成任务 | `graph.invoke(None, config=config)` |
| 提交人工中断的答案 | `graph.invoke(Command(resume=answer), config=config)` |
| 从指定的历史快照重放 | `graph.invoke(None, config=snapshot.config)` |

[线程续跑与检查点](https://docs.langchain.com/oss/python/langgraph/checkpointers#choose-how-to-continue-a-thread)

### 重放与分叉

以处理订单为例。第一次收到 `standard:BOX`，按标准订单处理。回到解析前的快照，可以用原输入重跑，也可以另存一份状态走优先处理。

【订单请求】→【parse_request 解析 SKU 和优先级】→【standard 标准处理 / priority 优先处理】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-checkpoint-fork.png" alt="解析订单后进入标准处理或优先处理的 LangGraph 拓扑">
</p>

| 操作 | 写法 | 从哪里接着跑 |
| --- | --- | --- |
| 重放（Replay） | `graph.invoke(None, config=snapshot.config)` | 用选中的历史状态，执行它的 `next` 列出的节点。 |
| 分叉（Fork） | `new_config = graph.update_state(snapshot.config, values, as_node=...)` | 先保存修改后的新检查点，再调用 `graph.invoke(None, config=new_config)` 执行。 |

```python
from typing import Literal, NotRequired, TypedDict

from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph


class RequestState(TypedDict):
    request: str
    sku: NotRequired[str]
    priority: NotRequired[bool]
    result: NotRequired[str]


def parse_request(state: RequestState) -> dict[str, str | bool]:
    print("  执行请求解析", state["request"])
    level, sku = state["request"].split(":", 1)
    return {"sku": sku, "priority": level == "priority"}


def route_request(state: RequestState) -> Literal["standard", "priority"]:
    return "priority" if state["priority"] else "standard"


def handle_standard(state: RequestState) -> dict[str, str]:
    return {"result": f"{state['sku']} 标准处理"}


def handle_priority(state: RequestState) -> dict[str, str]:
    return {"result": f"{state['sku']} 优先处理"}


if __name__ == "__main__":
    builder = StateGraph(RequestState)
    builder.add_node("parse_request", parse_request)
    builder.add_node("standard", handle_standard)
    builder.add_node("priority", handle_priority)
    builder.add_edge(START, "parse_request")
    builder.add_conditional_edges("parse_request", route_request)
    builder.add_edge("standard", END)
    builder.add_edge("priority", END)
    graph = builder.compile(checkpointer=InMemorySaver())
    config: RunnableConfig = {"configurable": {"thread_id": "fork-demo"}}

    result = graph.invoke({"request": "standard:BOX"}, config=config)
    original_end = graph.get_state(config).config
    print("原分支", result["result"])
    before_parse = next(
        item for item in graph.get_state_history(config) if item.next == ("parse_request",)
    )

    # 传 None 表示从指定快照继续。这里保留旧请求，重新执行解析和处理节点。
    replay = graph.invoke(None, config=before_parse.config)
    print("原输入重放", replay["result"])

    # 当作 START 的输出写入新 request。恢复后从 START 的后继 parse_request 开始。
    parse_again = graph.update_state(
        before_parse.config, {"request": "priority:BOX"}, as_node=START
    )
    print("修改输入后分叉，后续", graph.get_state(parse_again).next)
    print("  结果", graph.invoke(None, config=parse_again)["result"])

    # 从同一历史快照再开一支。直接提供 parse_request 的输出，让条件边选择后继。
    skip_parse = graph.update_state(
        before_parse.config, {"sku": "BOX", "priority": True}, as_node="parse_request"
    )
    print("提供解析结果后分叉，后续", graph.get_state(skip_parse).next)
    print("  结果", graph.invoke(None, config=skip_parse)["result"])

    # 使用原来的完整配置取回原分支终点。分叉写入的是新的检查点。
    print("再次查看原分支", graph.get_state(original_end).values["result"])
```

```text
  执行请求解析 standard:BOX
原分支 BOX 标准处理
  执行请求解析 standard:BOX
原输入重放 BOX 标准处理
修改输入后分叉，后续 ('parse_request',)
  执行请求解析 priority:BOX
  结果 BOX 优先处理
提供解析结果后分叉，后续 ('priority',)
  结果 BOX 优先处理
再次查看原分支 BOX 标准处理
```

`as_node` 表示本次修改算作哪个节点的输出。设为 `START` 时，更新后的请求还要经过 `parse_request`。设为 `"parse_request"` 时，`sku` 和 `priority` 被当作解析结果，条件边直接选择 `priority`。两条分叉都使用同一个历史快照，仍能用原分支的完整配置读回原结果。重放和分叉都会执行后续节点，节点里的模型调用和外部 API 也可能再次发生。 [LangGraph 时间旅行](https://docs.langchain.com/oss/python/langgraph/use-time-travel)

### MySQL 持久化

以保存用户的运动偏好为例。用线程 A 写入「羽毛球」，关闭 MySQL 连接再打开。用线程 A 读回检查点，再开线程 B 给同一个用户读偏好。

【输入运动偏好或查询】→【handle_preference 按用户读写 Store】→【返回回复并按线程保存检查点】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-mysql-memory.png" alt="保存并读取用户运动偏好的 LangGraph 拓扑">
</p>

已有项目按 `environment.yml` 同步。单独运行这个示例时，可以安装以下 MySQL 依赖。

```bash
conda install -n langgraph -c conda-forge pip pymysql=1.2.4 aiomysql=0.3.2 python-dotenv=1.2.4
conda run -n langgraph python -m pip install "langgraph-checkpoint-mysql==3.0.0" "asyncmy==0.2.18"
```

先创建学习数据库，并给连接账户建表权限。在脚本同目录新建 `.env`，填写自己的连接信息，并用 `.gitignore` 排除 `.env`。

```dotenv
MEMORY_MYSQL_DSN=mysql://demo_user:your-password@127.0.0.1:3306/langgraph_demo
```

```python
import os
from dataclasses import dataclass
from pathlib import Path
from typing import NotRequired, TypedDict
from uuid import uuid4

from dotenv import load_dotenv
from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.mysql.pymysql import PyMySQLSaver
from langgraph.graph import END, START, StateGraph
from langgraph.runtime import Runtime
from langgraph.store.mysql.pymysql import PyMySQLStore


class PreferenceState(TypedDict):
    favorite_sport: str | None
    reply: NotRequired[str]


@dataclass(frozen=True)
class UserContext:
    user_id: str


def handle_preference(state: PreferenceState, runtime: Runtime[UserContext]) -> dict[str, str]:
    store = runtime.store
    assert store is not None
    namespace = ("users", runtime.context.user_id, "preferences")

    # Store 按用户保存偏好，节点返回的 reply 由 Checkpointer 按线程保存。
    if state["favorite_sport"] is not None:
        store.put(namespace, "sport", {"name": state["favorite_sport"]})
    saved = store.get(namespace, "sport")
    return {"reply": f"偏好 {saved.value['name']}" if saved else "尚未记录运动偏好"}


if __name__ == "__main__":
    load_dotenv(Path(__file__).with_name(".env"))
    mysql_dsn = os.getenv("MEMORY_MYSQL_DSN")
    if not mysql_dsn:
        raise SystemExit("请在脚本同目录的 .env 中配置 MEMORY_MYSQL_DSN。")

    builder = StateGraph(PreferenceState, context_schema=UserContext)
    builder.add_node("handle_preference", handle_preference)
    builder.add_edge(START, "handle_preference")
    builder.add_edge("handle_preference", END)

    # 每次演示用新的用户和线程标识，重复运行时会写入独立的学习记录。
    demo_id = uuid4().hex
    context = UserContext(f"mysql-demo-{demo_id}")
    first_thread: RunnableConfig = {"configurable": {"thread_id": f"mysql-demo-{demo_id}-A"}}
    second_thread: RunnableConfig = {"configurable": {"thread_id": f"mysql-demo-{demo_id}-B"}}

    with (
        PyMySQLSaver.from_conn_string(mysql_dsn) as checkpointer,
        PyMySQLStore.from_conn_string(mysql_dsn) as store,
    ):
        # 两个后端分别管理各自的表，setup() 会在首次使用时建立所需结构。
        checkpointer.setup()
        store.setup()
        graph = builder.compile(checkpointer=checkpointer, store=store)
        result = graph.invoke(
            {"favorite_sport": "羽毛球"}, config=first_thread, context=context, durability="sync"
        )
        print("写入原线程与用户偏好", result["reply"])

    # 上一组连接已经关闭。重新创建后端对象，从数据库读回数据。
    with (
        PyMySQLSaver.from_conn_string(mysql_dsn) as checkpointer,
        PyMySQLStore.from_conn_string(mysql_dsn) as store,
    ):
        reopened = builder.compile(checkpointer=checkpointer, store=store)
        print("重连后读取原线程检查点", reopened.get_state(first_thread).values["reply"])

        # 新 thread_id 有自己的检查点。同一个 user_id 仍能从 Store 读取偏好。
        result = reopened.invoke({"favorite_sport": None}, config=second_thread, context=context)
        print("重连后新线程读取用户偏好", result["reply"])
```

```text
写入原线程与用户偏好 偏好 羽毛球
重连后读取原线程检查点 偏好 羽毛球
重连后新线程读取用户偏好 偏好 羽毛球
```

| 读取方式 | 查询范围 |
| --- | --- |
| `graph.get_state(first_thread)` | 按旧线程 ID 读回最近检查点。 |
| `store.get(("users", user_id, "preferences"), "sport")` | 按用户命名空间和固定键读取运动偏好。 |
| `store.search(namespace_prefix, filter={"name": "羽毛球"})` | 按命名空间前缀和 JSON 字段筛选，可以用 `limit` 和 `offset` 分页。 |

线程 B 能读到偏好，是因为它和线程 A 使用相同的 `user_id`，所以 Store 命名空间相同。两条线程各有自己的检查点。示例使用的 `langgraph-checkpoint-mysql==3.0.0` 支持按键读取和字段筛选，会忽略 `search(query=...)` 的自然语言文本。希望通过「喜欢什么球类」找到「喜欢打羽毛球」时，可以把 Store 接到支持向量索引的后端，例如 `PostgresStore` 加 pgvector。Checkpointer 可以继续使用 MySQL。 [MySQL 集成](https://pypi.org/project/langgraph-checkpoint-mysql/3.0.0/) · [Store 的语义检索](https://docs.langchain.com/oss/python/langgraph/stores#semantic-search)

### 语义检索

以推荐午餐为例。小黄的记忆写的是「午餐偏好无肉餐」，输入「素食推荐」时也应查到。再用小蓝发同样的请求，确认搜索范围仍是当前用户。

【用户与查询】→【find_memories 限定命名空间和记录类型】→【向量排序并返回相关偏好】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-semantic-memory.png" alt="按用户检索相关记忆的 LangGraph 拓扑">
</p>

```python
from dataclasses import dataclass
from typing import NotRequired, TypedDict

from langgraph.graph import END, START, StateGraph
from langgraph.runtime import Runtime
from langgraph.store.memory import InMemoryStore


class MemoryState(TypedDict):
    query: str
    matches: NotRequired[list[str]]


@dataclass(frozen=True)
class UserContext:
    user_id: str


def embed(texts: list[str]) -> list[list[float]]:
    # 每组词共享一个向量维度，因此字面不同的“无肉”和“素食”也能匹配。
    topics = (("素食", "无肉"), ("运动", "跑步"), ("饮料", "乌龙茶"))
    return [[float(any(word in text for word in synonyms)) for synonyms in topics] for text in texts]


def find_memories(state: MemoryState, runtime: Runtime[UserContext]) -> dict[str, list[str]]:
    store = runtime.store
    assert store is not None

    # 查询只扫描当前用户的命名空间，filter 再缩小到偏好记录。
    namespace = ("users", runtime.context.user_id, "memory")
    items = store.search(namespace, query=state["query"], filter={"kind": "preference"}, limit=2)
    # limit 只限制返回条数。此处用正分数过滤掉没有共同主题的记录。
    matches = [item.value["text"] for item in items if item.score is not None and item.score > 0]
    return {"matches": matches}


if __name__ == "__main__":
    # 只索引 text 字段。kind 留给元数据过滤，dims 必须与 embed 的输出维度一致。
    store = InMemoryStore(index={"dims": 3, "embed": embed, "fields": ["text"]})
    store.put(("users", "小黄", "memory"), "food", {"kind": "preference", "text": "午餐偏好无肉餐"})
    store.put(("users", "小黄", "memory"), "sport", {"kind": "preference", "text": "喜欢晚上跑步"})
    store.put(("users", "小黄", "memory"), "note", {"kind": "note", "text": "素食餐厅在装修"})
    store.put(("users", "小蓝", "memory"), "drink", {"kind": "preference", "text": "喜欢乌龙茶"})

    builder = StateGraph(MemoryState, context_schema=UserContext)
    builder.add_node("find_memories", find_memories)
    builder.add_edge(START, "find_memories")
    builder.add_edge("find_memories", END)
    graph = builder.compile(store=store)

    for user, query in (("小黄", "素食推荐"), ("小蓝", "素食推荐"), ("小蓝", "推荐饮料"), ("小黄", "停车地点")):
        result = graph.invoke({"query": query}, context=UserContext(user))
        print(f"{user} / {query} → {result['matches']}")
```

```text
小黄 / 素食推荐 → ['午餐偏好无肉餐']
小蓝 / 素食推荐 → []
小蓝 / 推荐饮料 → ['喜欢乌龙茶']
小黄 / 停车地点 → []
```

小黄查「素食」命中了「无肉餐」，因为示例的本地 embedding 把这两个词映射到同一维度。小蓝查同一句话为空，因为搜索走的是小蓝的命名空间。`filter` 只保留偏好，所以带「素食」的餐厅备注也没有返回。接入实际 embedding 模型时，索引维度要与模型输出维度一致，写入和查询使用兼容的向量表示。 [Store 的语义检索](https://docs.langchain.com/oss/python/langgraph/stores#semantic-search)

## 五、人工中断与恢复

### 单个中断

以发布审批为例。先生成草稿，审批节点把草稿和问题返回给调用方。审批人点击批准或拒绝后，调用方用原来的线程 ID 继续执行。

【文章标题】→【prepare_draft 生成草稿】→【review_draft 等待审批并记录结果】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-interrupt-resume.png" alt="生成草稿后进入人工审批的 LangGraph 拓扑">
</p>

图在 `review_draft` 内执行到 `interrupt(payload)` 时暂停。`payload` 是发给调用方的问题，可以包含草稿等可 JSON 序列化的数据。调用方下一次用原 `thread_id` 传入 `Command(resume=决定)`，这个决定就会成为节点里 `interrupt()` 的返回值。

```python
from typing import NotRequired, TypedDict

from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph
from langgraph.types import Command, interrupt


class ReviewState(TypedDict):
    title: str
    draft: NotRequired[str]
    status: NotRequired[str]


def prepare_draft(state: ReviewState) -> dict[str, str]:
    # 把准备工作放在上游，草稿会随检查点保存。
    print("准备草稿", state["title"])
    return {"draft": f"待发布内容《{state['title']}》"}


def review_draft(state: ReviewState) -> dict[str, str]:
    # 恢复时从本节点开头重新执行。interrupt() 在第二次运行时返回外部传来的决定。
    print("  进入审批节点")
    approved = interrupt({"question": "是否批准发布？", "draft": state["draft"]})
    return {"status": "已批准" if approved else "已拒绝"}


if __name__ == "__main__":
    builder = StateGraph(ReviewState)
    builder.add_node("prepare_draft", prepare_draft)
    builder.add_node("review_draft", review_draft)
    builder.add_edge(START, "prepare_draft")
    builder.add_edge("prepare_draft", "review_draft")
    builder.add_edge("review_draft", END)
    graph = builder.compile(checkpointer=InMemorySaver())

    for thread_id, approved in (("review-yes", True), ("review-no", False)):
        config: RunnableConfig = {"configurable": {"thread_id": thread_id}}
        paused = graph.invoke({"title": "LangGraph 学习记录"}, config=config, version="v2")
        print("暂停等待", paused.interrupts[0].value)
        # 已保存草稿，审批状态要等 review_draft 完成后才会写入。
        snapshot = graph.get_state(config)
        print("暂停时发布状态", snapshot.values.get("status"), "待执行", snapshot.next)

        # 用相同的 thread_id 恢复对应的中断。布尔值在脚本里代替真实用户操作。
        resumed = graph.invoke(Command(resume=approved), config=config, version="v2")
        print(f"线程 {thread_id} → {resumed.value['status']}")
```

```text
准备草稿 LangGraph 学习记录
  进入审批节点
暂停等待 {'question': '是否批准发布？', 'draft': '待发布内容《LangGraph 学习记录》'}
暂停时发布状态 None 待执行 ('review_draft',)
  进入审批节点
线程 review-yes → 已批准
准备草稿 LangGraph 学习记录
  进入审批节点
暂停等待 {'question': '是否批准发布？', 'draft': '待发布内容《LangGraph 学习记录》'}
暂停时发布状态 None 待执行 ('review_draft',)
  进入审批节点
线程 review-no → 已拒绝
```

| 看到的现象 | 原因 |
| --- | --- |
| `paused.interrupts[0].value` 里有草稿和问题 | 这是节点通过 `interrupt()` 发出的请求。示例使用 `version="v2"`，中断放在 `interrupts`，图的输出放在 `value`。 |
| `snapshot.next` 是 `('review_draft',)` | 草稿已保存，`status` 还没写入。`next` 表示从该快照继续时待执行的节点。 |
| 「进入审批节点」打印两次 | 第一次进入节点时暂停，恢复时从 `review_draft` 的开头再执行一次。上游的草稿已经保存在检查点里。 |

暂停后第一次 `invoke()` 已经返回，应用可以先把问题展示在网页上，审批结果到达后再发起第二次调用。审批可能跨进程时，用持久化的 Checkpointer 保存待恢复状态。审批后的写库或通知可以放到单独的节点，并用业务幂等键去重。 [LangGraph 中断与恢复](https://docs.langchain.com/oss/python/langgraph/interrupts#resuming-interrupts)

### 审批表单

以审核人修改文稿为例。表单要求填写非空正文，先提交空字符串观察校验错误，再用同一个线程提交正确的正文。

【原稿】→【edit_draft 暂停等表单】→【校验修改稿】→【preview_draft 生成预览】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-review-form.png" alt="起草、人工编辑和生成预览的 LangGraph 拓扑">
</p>

```python
from typing import NotRequired, TypedDict

from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph
from langgraph.types import Command, interrupt
from pydantic import BaseModel, Field, ValidationError


class DraftState(TypedDict):
    subject: str
    draft: NotRequired[str]
    preview: NotRequired[str]


class EditResponse(BaseModel):
    text: str = Field(min_length=1, description="审核后的正文")


def prepare_draft(state: DraftState) -> dict[str, str]:
    return {"draft": f"明天分享 {state['subject']}。"}


def edit_draft(state: DraftState) -> dict[str, str]:
    # response_schema 会把校验规则随中断发给调用方，恢复时也会验证回复。
    answer = interrupt(
        {"draft": state["draft"], "question": "请修改正文"},
        response_schema=EditResponse,
    )
    return {"draft": answer.text}


def preview_draft(state: DraftState) -> dict[str, str]:
    return {"preview": f"最终预览：{state['draft']}"}


if __name__ == "__main__":
    builder = StateGraph(DraftState)
    builder.add_node("prepare_draft", prepare_draft)
    builder.add_node("edit_draft", edit_draft)
    builder.add_node("preview_draft", preview_draft)
    builder.add_edge(START, "prepare_draft")
    builder.add_edge("prepare_draft", "edit_draft")
    builder.add_edge("edit_draft", "preview_draft")
    builder.add_edge("preview_draft", END)
    graph = builder.compile(checkpointer=InMemorySaver())
    config: RunnableConfig = {"configurable": {"thread_id": "draft-demo"}}

    paused = graph.invoke({"subject": "LangGraph"}, config=config, version="v2")
    request = paused.interrupts[0]
    print("等待编辑", request.value)
    assert request.response_schema is not None
    print("表单字段", sorted(request.response_schema["properties"]))

    try:
        graph.invoke(Command(resume={"text": ""}), config=config, version="v2")
    except ValidationError as error:
        print("空正文未通过校验", error.errors()[0]["type"])
    print("待完成节点", graph.get_state(config).next)

    # 修正表单后继续用原线程恢复，节点读取已通过校验的 EditResponse。
    feedback = {"text": "明天下午三点分享 LangGraph 中断机制。"}
    resumed = graph.invoke(Command(resume=feedback), config=config, version="v2")
    print(resumed.value["preview"])
```

```text
等待编辑 {'draft': '明天分享 LangGraph。', 'question': '请修改正文'}
表单字段 ['text']
空正文未通过校验 string_too_short
待完成节点 ('edit_draft',)
最终预览：明天下午三点分享 LangGraph 中断机制。
```

`response_schema=EditResponse` 随中断提供 JSON Schema，表单可以据此展示 `text` 字段。恢复时，空正文触发 `ValidationError`。修正后仍传原 `thread_id`，校验通过的 `EditResponse` 会作为 `interrupt()` 的返回值。这个参数从 LangGraph 1.2.12 起可用。 [中断回复 Schema](https://docs.langchain.com/oss/python/langgraph/interrupts#define-an-interrupt-response-schema)

### 并行中断

以订单补录为例。三个分支并行执行，其中两个分别询问姓名和年龄，另一个查询库存。三个分支都完成后才生成摘要。

【订单 SKU】→【ask_name 收姓名 / ask_age 收年龄 / read_stock 查库存】→【summarize 汇总】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-parallel-interrupts.png" alt="并行询问姓名、年龄及查询库存后汇总的 LangGraph 拓扑">
</p>

每个待回答的中断都有自己的 `id`。示例先从 `item.value["field"]` 识别业务字段，再用 `item.id` 构造 `Command(resume={中断 ID: 答案})`。同时提交两个答案和分两次提交都用这套写法。

```python
from typing import NotRequired, TypedDict

from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph
from langgraph.types import Command, interrupt


class OrderState(TypedDict):
    sku: str
    name: NotRequired[str]
    age: NotRequired[int]
    stock: NotRequired[int]
    summary: NotRequired[str]


def ask_name(state: OrderState) -> dict[str, str]:
    return {"name": interrupt({"field": "name", "question": "请输入姓名"})}


def ask_age(state: OrderState) -> dict[str, int]:
    return {"age": interrupt({"field": "age", "question": "请输入年龄"})}


def read_stock(state: OrderState) -> dict[str, int]:
    print(f"执行库存查询 {state['sku']}")
    return {"stock": 8}


def summarize(state: OrderState) -> dict[str, str]:
    return {"summary": f"{state['name']}，{state['age']} 岁，库存 {state['stock']} 件"}


if __name__ == "__main__":
    builder = StateGraph(OrderState)
    builder.add_node("ask_name", ask_name)
    builder.add_node("ask_age", ask_age)
    builder.add_node("read_stock", read_stock)
    builder.add_node("summarize", summarize)
    builder.add_edge(START, "ask_name")
    builder.add_edge(START, "ask_age")
    builder.add_edge(START, "read_stock")
    builder.add_edge(["ask_name", "ask_age", "read_stock"], "summarize")
    builder.add_edge("summarize", END)
    graph = builder.compile(checkpointer=InMemorySaver())

    for mode in ("一次回答", "分两次回答"):
        print(mode)
        config: RunnableConfig = {"configurable": {"thread_id": mode}}
        paused = graph.invoke({"sku": "APPLE"}, config=config, version="v2")

        # 库存分支已经完成。任务结果作为 pending writes 保存，供随后恢复使用。
        snapshot = graph.get_state(config)
        for task in sorted(snapshot.tasks, key=lambda task: task.name):
            print(f"  任务 {task.name}，待答 {len(task.interrupts)}，已写入 {task.result}")

        pending = {item.value["field"]: item.id for item in paused.interrupts}
        answers = {"name": "小黄", "age": 19}
        if mode == "分两次回答":
            # 即使只答一个问题，也用 ID 明确要恢复哪一个中断。
            partial = graph.invoke(
                Command(resume={pending["name"]: answers["name"]}), config=config, version="v2"
            )
            print("  只回答姓名，待执行", graph.get_state(config).next)
            print("  当前摘要", partial.value.get("summary"))
            # 从最新的待答列表取得剩下的问题。后续调用只需要提交这个答案。
            pending = {item.value["field"]: item.id for item in partial.interrupts}

        resume_map = {interrupt_id: answers[field] for field, interrupt_id in pending.items()}
        resumed = graph.invoke(Command(resume=resume_map), config=config, version="v2")
        print("  汇总", resumed.value["summary"])
```

```text
一次回答
执行库存查询 APPLE
  任务 ask_age，待答 1，已写入 None
  任务 ask_name，待答 1，已写入 None
  任务 read_stock，待答 0，已写入 {'stock': 8}
  汇总 小黄，19 岁，库存 8 件
分两次回答
执行库存查询 APPLE
  任务 ask_age，待答 1，已写入 None
  任务 ask_name，待答 1，已写入 None
  任务 read_stock，待答 0，已写入 {'stock': 8}
  只回答姓名，待执行 ('ask_age',)
  当前摘要 None
  汇总 小黄，19 岁，库存 8 件
```

| 容易碰到的情况 | 怎么处理 |
| --- | --- |
| 并行分支的返回顺序可能变化 | 用中断的 `id` 配对答案。比如 `field="age"` 对应的问题就提交年龄。 |
| 只收到其中一个答案 | 先用对应的 ID 恢复。示例只提交姓名时，`next` 仍有 `ask_age`，补上年龄才会汇总。 |
| 同一超步的库存查询已经完成 | 暂停时可从 `snapshot.tasks` 看到库存任务的结果。恢复会复用已保存的任务写入（pending writes），日志里每个线程只查一次库存。 |
| 表单传来的年龄是字符串 | `NotRequired[int]` 是状态的类型标注。可在应用接收答案时校验，或在 `interrupt()` 上用支持验证的 `response_schema` 声明回复类型。 |
| 一个节点内连续问多个问题 | 该节点重跑时按调用顺序取回已有答案。保持同一个节点内的 `interrupt()` 顺序一致。 |

中断会通过框架内部异常把控制权交回运行时。节点里有 `try/except` 时，让 `interrupt()` 在捕获范围外执行，避免宽泛的异常处理把暂停截住。 [并行中断与响应校验](https://docs.langchain.com/oss/python/langgraph/interrupts)

### 静态断点

以调试商品查询为例。商品名清理后，库存与价格在同一超步查询。先停在这两个查询开始前看输入，再停在它们结束后看结果，最后继续汇总。

【原始商品名】→【prepare 清理名称】→【read_stock 查库存 / read_price 查单价】→【summarize 汇总】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-static-breakpoints.png" alt="商品预处理、并行查询和汇总的 LangGraph 拓扑">
</p>

```python
from typing import NotRequired, TypedDict

from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph


class OrderState(TypedDict):
    sku: str
    normalized: NotRequired[str]
    stock: NotRequired[int]
    price: NotRequired[int]
    summary: NotRequired[str]


def prepare(state: OrderState) -> dict[str, str]:
    return {"normalized": state["sku"].strip().upper()}


def read_stock(state: OrderState) -> dict[str, int]:
    return {"stock": 8}


def read_price(state: OrderState) -> dict[str, int]:
    return {"price": 19}


def summarize(state: OrderState) -> dict[str, str]:
    return {"summary": f"{state['normalized']} / 库存 {state['stock']} / 单价 {state['price']}"}


if __name__ == "__main__":
    builder = StateGraph(OrderState)
    builder.add_node("prepare", prepare)
    builder.add_node("read_stock", read_stock)
    builder.add_node("read_price", read_price)
    builder.add_node("summarize", summarize)
    builder.add_edge(START, "prepare")
    builder.add_edge("prepare", "read_stock")
    builder.add_edge("prepare", "read_price")
    builder.add_edge(["read_stock", "read_price"], "summarize")
    builder.add_edge("summarize", END)

    graph = builder.compile(
        checkpointer=InMemorySaver(),
        interrupt_before=["read_stock"],
        interrupt_after=["read_price"],
    )
    config: RunnableConfig = {"configurable": {"thread_id": "debug-order"}}

    # read_stock 所在的并行超步开始前暂停，库存和价格都还没有写入。
    graph.invoke({"sku": " apple "}, config=config)
    before = graph.get_state(config)
    print("查询前", before.values, "待执行", sorted(before.next))

    # 传入 None 从原线程继续，执行完整个并行超步，再命中 read_price 的后断点。
    graph.invoke(None, config=config)
    after = graph.get_state(config)
    print("查询后", after.values, "待执行", list(after.next))

    # 两个查询已经完成，这次只执行汇总。
    result = graph.invoke(None, config=config)
    print("汇总", result["summary"], "待执行", list(graph.get_state(config).next))
```

```text
查询前 {'sku': ' apple ', 'normalized': 'APPLE'} 待执行 ['read_price', 'read_stock']
查询后 {'sku': ' apple ', 'normalized': 'APPLE', 'stock': 8, 'price': 19} 待执行 ['summarize']
汇总 APPLE / 库存 8 / 单价 19 待执行 []
```

| 断点 | 暂停时可以看到什么 |
| --- | --- |
| `interrupt_before=["read_stock"]` | 清理后的商品名已经写入，库存和价格两个节点都待执行。 |
| `interrupt_after=["read_price"]` | 库存和价格都已写入，`next` 只剩 `summarize`。 |

断点在**超步边界**生效。库存和价格同属一个并行超步，即使只给一条分支设置断点，也会在这个超步开始前或结束后暂停。设在 `compile()` 时，后续调用会沿用断点。设在 `invoke()` 时只作用于这次调用，继续时需要重复传入仍想保留的断点。

| 使用场景 | 暂停方式 | 用同一线程继续 |
| --- | --- | --- |
| 业务需要审批人或用户提交答案 | 节点内调用 `interrupt(payload)` | `graph.invoke(Command(resume=答案), config=config)` |
| 开发时查看某个超步前后的 State | `interrupt_before` 或 `interrupt_after` | `graph.invoke(None, config=config)` |

[LangGraph 静态断点调试](https://docs.langchain.com/oss/python/langgraph/interrupts#debugging-with-interrupts)

## 六、工具调用与 ReAct

### ReAct 循环

以查询商品为例。用户问苹果时，先查库存，有货再询价。梨缺货时，查完库存就回复。普通问候可以直接回答。示例用本地规则模拟模型的三种决策，运行时无需模型密钥。

【用户提问】→【decide 决定回答或请求工具】→【tools 执行请求】→【回到 decide 读取结果】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-react-tool-loop.png" alt="模型决策、工具执行与回到决策节点的 LangGraph 拓扑">
</p>

ReAct 由 **Reasoning（推理）** 和 **Acting（行动）** 组合而来。在图里，模型根据对话决定下一步，工具返回新的观察结果，模型再决定继续调用工具还是结束这一轮。

| 组件 | 在这一轮做什么 |
| --- | --- |
| `@tool` | 用函数名、参数类型和 docstring 定义可调用的工具。固定执行的业务节点仍可以直接注册普通函数。 |
| 模型节点 | 生成 `AIMessage`。需要工具时，在 `tool_calls` 中填写工具名、参数和调用 ID。 |
| `tools_condition` | 检查最近的模型消息。有 `tool_calls` 就走 `tools`，否则走 `END`。 |
| `ToolNode` | 根据请求里的工具名执行函数，将普通结果包装成 `ToolMessage`，用原请求的 ID 填写 `tool_call_id`。 |

```python
from langchain_core.messages import AIMessage, HumanMessage, ToolCall, ToolMessage
from langchain_core.tools import tool
from langgraph.graph import END, START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode, tools_condition


@tool
def check_stock(product: str) -> int:
    """查询商品的可售库存数量。"""
    stock = {"苹果": 6, "梨": 0}
    return stock.get(product, 0)


@tool
def get_price(product: str) -> int:
    """查询有库存商品的单价，单位为元。"""
    prices = {"苹果": 5}
    return prices[product]


def decide(state: MessagesState) -> dict[str, list[AIMessage]]:
    messages = state["messages"]
    question = next(
        message.text for message in reversed(messages) if isinstance(message, HumanMessage)
    )
    product = question.removeprefix("查询").strip()
    latest = messages[-1]

    # 模拟模型根据对话和最近一次工具结果作出选择。每次工具运行后都回到这里。
    if isinstance(latest, ToolMessage):
        if latest.name == "get_price":
            return {"messages": [AIMessage(content=f"{product}有货，单价 {latest.text} 元。")]}
        if int(latest.text) == 0:
            return {"messages": [AIMessage(content=f"{product}暂时缺货。")]}
        tool_name = "get_price"
    elif question.startswith("查询") and product:
        tool_name = "check_stock"
    else:
        return {"messages": [AIMessage(content="你好！可以发我‘查询苹果’来查询商品。")]}

    # 工具调用是 AIMessage 中的结构化数据。ToolNode 按 name 分发，再用同一个 ID 回填结果。
    call = ToolCall(name=tool_name, args={"product": product}, id=f"call-{len(messages)}")
    return {"messages": [AIMessage(content="", tool_calls=[call])]}


if __name__ == "__main__":
    builder = StateGraph(MessagesState)
    builder.add_node("decide", decide)
    builder.add_node("tools", ToolNode([check_stock, get_price]))
    builder.add_edge(START, "decide")
    # tools_condition 读取最近一条 AIMessage。有工具调用就执行工具，否则结束本轮。
    builder.add_conditional_edges("decide", tools_condition, {"tools": "tools", END: END})
    builder.add_edge("tools", "decide")
    graph = builder.compile()

    for question in ("查询苹果", "查询梨", "你好"):
        print(f"用户：{question}")
        # 用 updates 单独看每个节点本次返回的消息，方便对照请求和工具结果。
        input_state = {"messages": [HumanMessage(content=question)]}
        for update in graph.stream(input_state, stream_mode="updates"):
            changes = next(iter(update.values()))
            for message in changes["messages"]:
                if isinstance(message, ToolMessage):
                    print(f"  工具 {message.name} [{message.tool_call_id}] → {message.text}")
                elif isinstance(message, AIMessage) and message.tool_calls:
                    for call in message.tool_calls:
                        print(f"  请求工具 {call['name']} [{call['id']}]")
                else:
                    print(f"助手：{message.text}")
```

```text
用户：查询苹果
  请求工具 check_stock [call-1]
  工具 check_stock [call-1] → 6
  请求工具 get_price [call-3]
  工具 get_price [call-3] → 5
助手：苹果有货，单价 5 元。
用户：查询梨
  请求工具 check_stock [call-1]
  工具 check_stock [call-1] → 0
助手：梨暂时缺货。
用户：你好
助手：你好！可以发我‘查询苹果’来查询商品。
```

苹果这轮有两次请求，库存结果让 `decide` 发出询价请求，单价结果让它直接回答。日志里每个工具结果的 ID 都与对应请求相同。梨这轮只走一次工具节点，问候则从 `decide` 直接结束。

手写 `StateGraph` 接真实聊天模型时，先执行 `model_with_tools = model.bind_tools(tools)`，让模型节点调用 `model_with_tools.invoke(messages)`。执行侧把同一份工具列表交给 `ToolNode(tools)`。用 LangChain 的 `create_agent(model, tools=tools)` 时，Agent 会组织模型绑定和执行循环。两种方式都可以复用 `@tool` 定义。 [模型工具调用](https://docs.langchain.com/oss/python/langchain/models#tool-calling) · [LangChain Agent 工具](https://docs.langchain.com/oss/python/langchain/agents#tools)

### 接入聊天模型

以查询苹果库存为例。沿用 ReAct 的模型节点与工具节点，这次由聊天模型返回工具请求。模型收到工具结果后再回答用户。

【用户查库存】→【model 返回 tool_calls】→【tools 查询库存】→【model 依据 ToolMessage 回答】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-chat-model-tools.png" alt="模型调用库存工具后接收结果的 LangGraph 拓扑">
</p>

以下示例需要 `langchain-openai`。单独试跑时，在示例脚本同目录的 `.env` 填写 `OPENAI_API_KEY` 和支持工具调用的 `OPENAI_MODEL`。集成包按学习项目的依赖规则安装，例如 `conda run -n langgraph python -m pip install "langchain-openai==1.8.0"`，密钥只保存在本地。

```python
import os
from pathlib import Path

from dotenv import load_dotenv
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from langchain_core.tools import tool
from langchain_openai import ChatOpenAI
from langgraph.graph import END, START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode, tools_condition


@tool
def check_stock(product: str) -> int:
    """按商品名查询可用库存。"""
    return {"苹果": 6, "梨": 0}.get(product, 0)


def main() -> None:
    load_dotenv(Path(__file__).with_name(".env"))
    model_name = os.getenv("OPENAI_MODEL")
    if not model_name or not os.getenv("OPENAI_API_KEY"):
        raise SystemExit("请在脚本同目录的 .env 中设置 OPENAI_MODEL 和 OPENAI_API_KEY。")

    tools = [check_stock]
    # 绑定模型的参数描述与 ToolNode 的实际执行工具，使用同一份列表。
    chat_model = ChatOpenAI(model=model_name, timeout=30, max_retries=0)
    bound_model = chat_model.bind_tools(tools)

    def call_model(state: MessagesState) -> dict[str, list[AIMessage]]:
        # 同一条边也会把调用过工具的历史送回模型。
        response = bound_model.invoke(state["messages"])
        assert isinstance(response, AIMessage)
        return {"messages": [response]}

    builder = StateGraph(MessagesState)
    builder.add_node("model", call_model)
    builder.add_node("tools", ToolNode(tools))
    builder.add_edge(START, "model")
    builder.add_conditional_edges("model", tools_condition, {"tools": "tools", END: END})
    builder.add_edge("tools", "model")
    graph = builder.compile()

    result = graph.invoke(
        {"messages": [HumanMessage(content="请用库存工具查一下苹果还有几件。")]},
        config={"recursion_limit": 6},
    )
    for message in result["messages"]:
        if isinstance(message, AIMessage):
            for call in message.tool_calls:
                print("工具请求", call["name"], call["args"], call["id"])
        if isinstance(message, ToolMessage):
            print("工具结果", message.tool_call_id, message.text)
    print("最终答复", result["messages"][-1].text)


if __name__ == "__main__":
    main()
```

```text
工具请求 check_stock {'product': '苹果'} call-stock
工具结果 call-stock 6
最终答复 苹果还有 6 件。
```

上面输出来自本地接口模拟。接入真实模型后，措辞和工具调用 ID 由模型服务决定。检查时可以看 `AIMessage.tool_calls` 里的 ID 是否与 `ToolMessage.tool_call_id` 一致，以及工具返回的库存数是否用于最终回答。 [ChatOpenAI 工具调用](https://docs.langchain.com/oss/python/integrations/chat/openai#tool-calling)

### ToolRuntime

以修改用户称呼为例。模型只提交新称呼「小黄」。应用在调用图时提供当前用户和线程，工具用这些信息更新图内状态和用户偏好。

【模型传入 alias】→【ToolNode 注入运行时信息并执行 set_alias】→【写状态、存偏好、返回工具消息】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-tool-runtime.png" alt="ToolNode 注入运行信息并执行 set_alias 的 LangGraph 拓扑">
</p>

`runtime: ToolRuntime[UserContext, ProfileState]` 由 `ToolNode` 在执行工具时自动注入。普通图节点用 `Runtime[Context]` 读取运行上下文，工具用 `ToolRuntime` 还能拿到这次工具调用的 ID 等信息。

| 属性 | 数据从哪来 | 示例用途 |
| --- | --- | --- |
| `runtime.state` | 调用工具时的图 State | 读取旧称呼 `alias`。 |
| `runtime.context` | `graph.invoke(..., context=...)` 传入的上下文 | 读取应用提供的 `user_id`。 |
| `runtime.config` | 本次执行的配置 | 从 `configurable` 读取 `thread_id`。 |
| `runtime.store` | `compile(store=...)` 时配置的 Store | 按用户命名空间保存偏好。 |
| `runtime.tool_call_id` | 当前 `AIMessage.tool_calls` 项的 ID | 生成与这次请求配对的 `ToolMessage`。 |

```python
from dataclasses import dataclass
from typing import NotRequired

from langchain_core.messages import AIMessage, ToolMessage
from langchain_core.runnables import RunnableConfig
from langchain_core.tools import tool
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode, ToolRuntime
from langgraph.store.memory import InMemoryStore
from langgraph.types import Command


@dataclass(frozen=True)
class UserContext:
    user_id: str


class ProfileState(MessagesState):
    alias: NotRequired[str]


@tool
def set_alias(alias: str, runtime: ToolRuntime[UserContext, ProfileState]) -> Command:
    """设置用户的显示称呼。"""
    # ToolNode 自动注入 runtime，模型的参数 Schema 中只有 alias。
    previous = runtime.state.get("alias", "访客")
    thread_id = runtime.config["configurable"]["thread_id"]
    user_id = runtime.context.user_id
    print(f"线程 {thread_id}，用户 {user_id}，旧称呼 {previous}")

    store = runtime.store
    call_id = runtime.tool_call_id
    assert store is not None and call_id is not None
    store.put(("users", user_id), "profile", {"alias": alias})

    # Command.update 同时写入普通状态字段和匹配本次调用的 ToolMessage。
    reply = ToolMessage(content=f"称呼已改为{alias}", tool_call_id=call_id)
    return Command(update={"alias": alias, "messages": [reply]})


if __name__ == "__main__":
    builder = StateGraph(ProfileState, context_schema=UserContext)
    builder.add_node("tools", ToolNode([set_alias]))
    builder.add_edge(START, "tools")
    builder.add_edge("tools", END)
    store = InMemoryStore()
    graph = builder.compile(store=store, checkpointer=InMemorySaver())

    config: RunnableConfig = {"configurable": {"thread_id": "profile-thread"}}
    request = AIMessage(
        content="",
        tool_calls=[{"name": "set_alias", "args": {"alias": "小黄"}, "id": "alias-01"}],
    )
    schema = set_alias.tool_call_schema
    print("模型可见参数", sorted(schema.model_json_schema()["properties"]))
    result = graph.invoke(
        {"messages": [request], "alias": "访客"}, config=config, context=UserContext("user-01")
    )
    print("图状态", result["alias"])
    response = result["messages"][-1]
    assert isinstance(response, ToolMessage)
    print(f"工具响应 {response.tool_call_id} → {response.text}")
    saved = store.get(("users", "user-01"), "profile")
    print("Store 记录", saved.value if saved else None)
```

```text
模型可见参数 ['alias']
线程 profile-thread，用户 user-01，旧称呼 访客
图状态 小黄
工具响应 alias-01 → 称呼已改为小黄
Store 记录 {'alias': '小黄'}
```

`store.put(...)` 保存的是用户维度的偏好。工具返回 `Command(update=...)`，把新称呼和 `ToolMessage` 写进当前图的状态。脚本直接打印工具 Schema，能看到模型只需填写 `alias`，用户 ID 等信息由应用提供。 [工具运行时与 Command](https://docs.langchain.com/oss/python/langchain/tools)

### 工具重试

以库存服务暂时断连为例。第一次调用可能失败，但下一次就成功。示例还演示持续断连和传入不支持的 SKU，分别观察重试耗尽和参数错误。

【模型请求查库存】→【ToolNode 逐项调用 wrap_tool_call】→【返回成功结果或错误】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-tool-retry.png" alt="ToolNode 调用库存工具 lookup_stock 的 LangGraph 拓扑">
</p>

`wrap_tool_call(request, execute)` 是 `ToolNode` 提供的单次工具调用钩子。同一个节点收到多条工具请求时，包装器围绕每条请求执行。多次调用 `execute(request)` 就是重跑当前这一个工具。异步入口使用 `awrap_tool_call`。 [ToolNode API](https://reference.langchain.com/python/langgraph.prebuilt/tool_node/ToolNode)

```python
from collections.abc import Callable
from dataclasses import dataclass

from langchain_core.messages import AIMessage, ToolMessage
from langchain_core.tools import tool
from langgraph.graph import END, START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode, ToolRuntime
from langgraph.prebuilt.tool_node import ToolCallRequest
from langgraph.types import Command


@dataclass
class RetryContext:
    failures_remaining: int
    max_attempts: int = 3


@tool
def lookup_stock(sku: str, runtime: ToolRuntime[RetryContext, MessagesState]) -> int:
    """读取演示商品的库存。"""
    if sku != "APPLE":
        raise ValueError("示例只支持 APPLE")
    # 模拟服务连续失败几次。每次 graph.invoke 都会收到新的上下文。
    if runtime.context.failures_remaining > 0:
        runtime.context.failures_remaining -= 1
        raise ConnectionError("模拟库存服务短暂不可用")
    return 8


def retry_call(
    request: ToolCallRequest,
    execute: Callable[[ToolCallRequest], ToolMessage | Command],
) -> ToolMessage | Command:
    for attempt in range(1, request.runtime.context.max_attempts + 1):
        print(f"  工具第 {attempt} 次尝试")
        try:
            # 调回 execute(request) 只重跑本次工具调用。
            return execute(request)
        except ConnectionError as error:
            print(f"  {error}")

    # 重试耗尽后提供带原调用 ID 的错误消息，让后续节点能够解释失败。
    call_id = request.runtime.tool_call_id
    assert call_id is not None
    return ToolMessage(
        content="重试耗尽", name=request.tool_call["name"], tool_call_id=call_id, status="error"
    )


if __name__ == "__main__":
    builder = StateGraph(MessagesState, context_schema=RetryContext)
    # 让工具异常到达包装器，由它决定哪些异常需要重试。
    builder.add_node(
        "tools", ToolNode([lookup_stock], handle_tool_errors=False, wrap_tool_call=retry_call)
    )
    builder.add_edge(START, "tools")
    builder.add_edge("tools", END)
    graph = builder.compile()

    scenarios = (("可恢复", "APPLE", 1), ("持续故障", "APPLE", 4), ("参数错误", "OTHER", 0))
    for label, sku, failures in scenarios:
        print(label)
        call = {"name": "lookup_stock", "args": {"sku": sku}, "id": "stock-01"}
        try:
            result = graph.invoke(
                {"messages": [AIMessage(content="", tool_calls=[call])]},
                context=RetryContext(failures_remaining=failures),
            )
            message = result["messages"][-1]
            print(f"  {message.tool_call_id} / {message.status} → {message.text}")
        except ValueError as error:
            print(f"  直接失败 → {error}")
```

```text
可恢复
  工具第 1 次尝试
  模拟库存服务短暂不可用
  工具第 2 次尝试
  stock-01 / success → 8
持续故障
  工具第 1 次尝试
  模拟库存服务短暂不可用
  工具第 2 次尝试
  模拟库存服务短暂不可用
  工具第 3 次尝试
  模拟库存服务短暂不可用
  stock-01 / error → 重试耗尽
参数错误
  工具第 1 次尝试
  直接失败 → 示例只支持 APPLE
```

示例把 `handle_tool_errors` 设为 `False`，让工具抛出的异常能传给包装器。包装器只捕获 `ConnectionError`，最多尝试三次（含首次）。用尽次数时返回 `status="error"` 的 `ToolMessage`，仍保留原工具调用 ID。业务参数错误直接抛出。

| 想重试的范围 | 用法 |
| --- | --- |
| 整个图节点 | 给节点配置 `RetryPolicy`。如果失败的节点是 `ToolNode`，重试范围是整次节点执行。 |
| `ToolNode` 内的一条工具请求 | 通过 `wrap_tool_call` 实现重试条件、次数和耗尽处理。 |
| `create_agent()` 内的一条工具请求 | 在 `middleware` 中配置 `ToolRetryMiddleware`，可设置退避、异常类型与耗尽行为。 |

[LangGraph 容错](https://docs.langchain.com/oss/python/langgraph/fault-tolerance) · [LangChain 工具重试](https://docs.langchain.com/oss/python/langchain/middleware/built-in#tool-retry)

### 工具缓存

以生成商品标签为例。前两次都查 `APPLE`，第三次查 `PEAR`。三个调用的 ID 各不相同，第二次可以复用第一次得到的标签内容。

【工具名与参数】→【wrap_tool_call 查询缓存】→【命中则复用内容，未命中则执行工具】→【返回本次 ToolMessage】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-tool-cache.png" alt="ToolNode 调用商品标签工具 lookup_label 的 LangGraph 拓扑">
</p>

```python
import json
from collections.abc import Callable
from dataclasses import dataclass, field

from langchain_core.messages import AIMessage, ToolMessage
from langchain_core.tools import tool
from langgraph.graph import END, START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode
from langgraph.prebuilt.tool_node import ToolCallRequest
from langgraph.types import Command


@dataclass
class CacheContext:
    results: dict[tuple[str, str], str] = field(default_factory=dict)


@tool
def lookup_label(sku: str) -> str:
    """生成指定商品的标签。"""
    print(f"  工具实际执行 {sku}")
    return f"商品 {sku}"


def use_cache(
    request: ToolCallRequest,
    execute: Callable[[ToolCallRequest], ToolMessage | Command],
) -> ToolMessage | Command:
    call = request.tool_call
    # 参数排序后再序列化，相同参数即使写入顺序不同也能得到同一个键。
    key = (call["name"], json.dumps(call["args"], sort_keys=True, ensure_ascii=False))
    cache = request.runtime.context.results
    if key in cache:
        call_id = request.runtime.tool_call_id
        assert call_id is not None
        print("  命中缓存")
        # 缓存只存内容。返回前为本次调用构造消息，避免复用旧的 tool_call_id。
        return ToolMessage(content=cache[key], name=call["name"], tool_call_id=call_id)

    result = execute(request)
    if isinstance(result, ToolMessage) and result.status == "success" and isinstance(result.content, str):
        cache[key] = result.content
    return result


if __name__ == "__main__":
    builder = StateGraph(MessagesState, context_schema=CacheContext)
    builder.add_node("tools", ToolNode([lookup_label], wrap_tool_call=use_cache))
    builder.add_edge(START, "tools")
    builder.add_edge("tools", END)
    graph = builder.compile()

    # 在三次顺序调用中传入同一个进程内缓存，模拟应用复用查询结果。
    context = CacheContext()
    for number, sku in enumerate(("APPLE", "APPLE", "PEAR"), start=1):
        call = {"name": "lookup_label", "args": {"sku": sku}, "id": f"label-{number}"}
        result = graph.invoke({"messages": [AIMessage(content="", tool_calls=[call])]}, context=context)
        message = result["messages"][-1]
        print(f"{message.tool_call_id} → {message.text}")
```

```text
  工具实际执行 APPLE
label-1 → 商品 APPLE
  命中缓存
label-2 → 商品 APPLE
  工具实际执行 PEAR
label-3 → 商品 PEAR
```

| 调用 | 是否执行工具 | 返回的 `tool_call_id` |
| --- | --- | --- |
| 第一次查 `APPLE` | 执行并保存结果内容 | `label-1` |
| 第二次查 `APPLE` | 命中缓存，使用已有内容构造新消息 | `label-2` |
| 查询 `PEAR` | 参数变化，执行工具 | `label-3` |

不同调用可以共享结果内容，`ToolMessage` 仍要用本次请求的 ID。这里缓存的是只依赖工具名和参数的成功结果。实际查询如果还依赖用户、租户或数据版本，缓存键也要包含这些条件，并根据数据时效设置过期时间。

## 七、流式输出与诊断

### 状态流

以处理库存数量为例。输入 `3 件`，第一个节点加一，第二个节点翻倍。单位字段始终保留，用它对照完整 State 和节点更新各包含哪些字段。

【3 件】→【increment 加一得 4 件】→【double 翻倍得 8 件】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-stream-state.png" alt="依次加一和翻倍的 LangGraph 拓扑">
</p>

`invoke()` 在一次调用结束或暂停后返回结果。`stream()` 运行期间逐段产出数据，用 `for` 消费。异步调用用 `astream()` 和 `async for`，两者都用 `stream_mode` 选择数据。

| `stream_mode` | 返回什么 | 常见用途 |
| --- | --- | --- |
| `values` | 初始 State 和每个超步后的完整 State。 | 用最新快照刷新界面。 |
| `updates` | 以节点名为键的本次更新。同一超步的多个节点可以各自发出更新。 | 查看哪个节点写了哪些字段。 |
| `messages` | 模型消息块及其元数据。 | 边生成边展示答复。 |
| `custom` | 节点或工具通过 stream writer 主动发出的数据。 | 展示进度、阶段或业务事件。 |
| `checkpoints` | 检查点快照，包含状态和后续节点。 | 看流程保存在哪里。 |
| `tasks` | 任务开始和结束事件，包含错误与中断等信息。 | 查看节点何时启动、暂停或完成。 |
| `debug` | 带超步编号等细节的检查点与任务事件。 | 对照超步追踪执行过程。 |

```python
import asyncio
from typing import TypedDict

from langgraph.graph import END, START, StateGraph
from langgraph.graph.state import CompiledStateGraph


class NumberState(TypedDict):
    number: int
    unit: str


def increment(state: NumberState) -> dict[str, int]:
    return {"number": state["number"] + 1}


def double(state: NumberState) -> dict[str, int]:
    return {"number": state["number"] * 2}


async def show_async(graph: CompiledStateGraph, input_state: NumberState) -> None:
    # astream 用 async for 消费，同一套 stream_mode 也适用于同步 stream。
    async for part in graph.astream(
        input_state, stream_mode=["updates", "values"], version="v2"
    ):
        # v2 始终返回 type、ns、data。根图事件的命名空间 ns 为空元组。
        print(f"  {part['type']} ns={part['ns']} → {part['data']}")


if __name__ == "__main__":
    builder = StateGraph(NumberState)
    builder.add_node("increment", increment)
    builder.add_node("double", double)
    builder.add_edge(START, "increment")
    builder.add_edge("increment", "double")
    builder.add_edge("double", END)
    graph = builder.compile()
    input_state: NumberState = {"number": 3, "unit": "件"}

    print("v1 单模式")
    for values in graph.stream(input_state, stream_mode="values", version="v1"):
        # values 包含初始状态和每个超步提交后的完整状态。
        print(f"  {values}")

    print("v1 多模式")
    for mode, data in graph.stream(
        input_state, stream_mode=["updates", "values"], version="v1"
    ):
        # updates 以节点名为键，只包含节点本次返回的更新。
        print(f"  {mode} → {data}")

    print("v2 异步流")
    asyncio.run(show_async(graph, input_state))
```

```text
v1 单模式
  {'number': 3, 'unit': '件'}
  {'number': 4, 'unit': '件'}
  {'number': 8, 'unit': '件'}
v1 多模式
  values → {'number': 3, 'unit': '件'}
  updates → {'increment': {'number': 4}}
  values → {'number': 4, 'unit': '件'}
  updates → {'double': {'number': 8}}
  values → {'number': 8, 'unit': '件'}
v2 异步流
  values ns=() → {'number': 3, 'unit': '件'}
  updates ns=() → {'increment': {'number': 4}}
  values ns=() → {'number': 4, 'unit': '件'}
  updates ns=() → {'double': {'number': 8}}
  values ns=() → {'number': 8, 'unit': '件'}
```

`increment` 只返回 `{"number": 4}`，所以 `updates` 中只有这次写入的字段。`values` 同时包含未被修改的 `unit`。旧的 `version="v1"` 会随订阅模式数量改变片段形状。只订阅一个模式直接拿到数据，订阅多个模式得到 `(mode, data)`。`version="v2"` 统一返回 `type`、`ns` 和 `data`，根图的 `ns` 是空元组。 [LangGraph 流式输出](https://docs.langchain.com/oss/python/langgraph/streaming)

### 文本与进度

以学习助手为例。图先检查请求，再生成答复。两个节点都会调用模型，页面只展示答复节点的文字，并单独显示检查和回答进度。示例使用本地假模型，每个汉字都可以作为一个片段观察。

【用户提问】→【review 检查请求并报告进度】→【answer 生成答复并报告完成】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-stream-messages-progress.png" alt="先检查请求再生成答复的 LangGraph 拓扑">
</p>

```python
from typing import NotRequired

from langchain_core.language_models.fake_chat_models import FakeListChatModel
from langchain_core.messages import AIMessage, HumanMessage
from langgraph.graph import END, START, MessagesState, StateGraph
from langgraph.runtime import Runtime


class ChatState(MessagesState):
    review_note: NotRequired[str]


def review(state: ChatState, runtime: Runtime) -> dict[str, str]:
    # 自定义事件发送给流的消费者，return 负责更新图状态。
    runtime.stream_writer({"stage": "检查请求", "progress": 0})
    # 中间模型也能产生消息块，即使它的结果最终写入 review_note。
    result = FakeListChatModel(responses=["检查完成"]).invoke(state["messages"])
    return {"review_note": result.text}


def answer(state: ChatState, runtime: Runtime) -> dict[str, list[AIMessage]]:
    runtime.stream_writer({"stage": "生成答复", "progress": 50})
    # 图以 messages 模式运行时，节点内的模型 invoke() 也能产生消息块。
    result = FakeListChatModel(responses=["可以开始学习。"]).invoke(state["messages"])
    runtime.stream_writer({"stage": "完成", "progress": 100})
    return {"messages": [result]}


if __name__ == "__main__":
    builder = StateGraph(ChatState)
    builder.add_node("review", review)
    builder.add_node("answer", answer)
    builder.add_edge(START, "review")
    builder.add_edge("review", "answer")
    builder.add_edge("answer", END)
    graph = builder.compile()

    sources: set[str] = set()
    visible: list[str] = []
    for part in graph.stream(
        {"messages": [HumanMessage(content="我能开始学习了吗？")]},
        stream_mode=["messages", "custom"],
        version="v2",
    ):
        if part["type"] == "custom":
            event = part["data"]
            print(f"进度 {event['stage']} {event['progress']}%")
        elif part["type"] == "messages":
            # data 包含消息块和元数据。页面只接收 answer 的非空正文片段。
            message, metadata = part["data"]
            node = metadata["langgraph_node"]
            sources.add(node)
            if node == "answer" and message.text:
                visible.append(message.text)
                print(f"答复片段 {message.text!r}")

    print("有模型片段的节点", sorted(sources))
    print("拼接后的答复", "".join(visible))
```

```text
进度 检查请求 0%
进度 生成答复 50%
答复片段 '可'
答复片段 '以'
答复片段 '开'
答复片段 '始'
答复片段 '学'
答复片段 '习'
答复片段 '。'
进度 完成 100%
有模型片段的节点 ['answer', 'review']
拼接后的答复 可以开始学习。
```

`messages` 片段的 `data` 是 `(message, metadata)`。通过 `metadata["langgraph_node"]` 筛出 `answer`，就可以逐块展示正文，同时保留 `review` 在图内生成的检查结果。`custom` 里的进度由 `runtime.stream_writer(...)` 发出，状态更新仍通过节点的 `return` 提交。工具也可以用 `ToolRuntime.stream_writer` 发进度。 [模型消息与自定义流](https://docs.langchain.com/oss/python/langgraph/streaming)

### 运行诊断

以确认商品名为例。先把 `" apple "` 规整为 `APPLE`，再等待人工确认。首次运行和恢复都打开诊断流，观察哪个节点已经做完，哪个节点在等待回复。

【原始商品名】→【normalize 规整名称】→【confirm 暂停确认】→【同一线程恢复并写入结果】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-stream-diagnostics.png" alt="规范商品名并等待人工确认的 LangGraph 拓扑">
</p>

示例编译时设置了 `InMemorySaver`，两次调用使用同一个 `thread_id`。

| 想检查什么 | 读哪个模式和字段 |
| --- | --- |
| 保存的 State 和下一步 | `checkpoints` 的 `values`、`next` 和 `metadata["step"]`。 |
| 启动了哪个节点、由什么触发 | `tasks` 开始事件中的 `name`、`input` 和 `triggers`。 |
| 任务失败或等待人工答复 | `tasks` 的结束事件，分别查看 `error` 和 `interrupts`。 |
| 事件属于哪个超步 | `debug` 的 `type` 和 `step`。 |

```python
from typing import NotRequired, TypedDict

from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph
from langgraph.graph.state import CompiledStateGraph
from langgraph.types import Command, interrupt


class ReviewState(TypedDict):
    name: str
    result: NotRequired[str]


def normalize(state: ReviewState) -> dict[str, str]:
    return {"name": state["name"].strip().upper()}


def confirm(state: ReviewState) -> dict[str, str]:
    answer = interrupt({"question": "确认商品名？", "name": state["name"]})
    return {"result": f"{state['name']} {'已确认' if answer is True else '待修改'}"}


def show_run(
    graph: CompiledStateGraph, graph_input: ReviewState | Command, config: RunnableConfig
) -> None:
    for part in graph.stream(
        graph_input, config=config, stream_mode=["checkpoints", "tasks", "debug"], version="v2"
    ):
        data = part["data"]
        if part["type"] == "checkpoints":
            # 检查点流记录快照和后续节点，且需要 checkpointer。
            print(f"检查点 step={data['metadata']['step']}，后续 {data['next']}，值 {data['values']}")
        elif part["type"] == "tasks":
            # 开始事件有 input 和 triggers。结束事件报告 result、error 与 interrupts。
            if "input" in data:
                print(f"任务开始 {data['name']}，触发来源 {data['triggers']}")
            else:
                # 任务流里的中断已序列化成字典，可以直接取出发给调用方的问题。
                pending = [item["value"] for item in data["interrupts"]]
                print(f"任务结束 {data['name']}，错误 {data['error']}，中断 {pending}")
        elif part["type"] == "debug":
            # debug 统一包装任务和检查点信息。这里只显示类型与超步，避免重复打印整份状态。
            print(f"调试事件 {data['type']}，超步 {data['step']}")


if __name__ == "__main__":
    builder = StateGraph(ReviewState)
    builder.add_node("normalize", normalize)
    builder.add_node("confirm", confirm)
    builder.add_edge(START, "normalize")
    builder.add_edge("normalize", "confirm")
    builder.add_edge("confirm", END)
    graph = builder.compile(checkpointer=InMemorySaver())
    config: RunnableConfig = {"configurable": {"thread_id": "diagnostics"}}

    print("首次运行")
    show_run(graph, {"name": " apple "}, config)
    print("恢复运行")
    # 使用同一个线程恢复，继续观察任务和检查点事件。
    show_run(graph, Command(resume=True), config)
    print("最终状态", graph.get_state(config).values)
```

```text
首次运行
检查点 step=-1，后续 ['__start__']，值 {}
调试事件 checkpoint，超步 -1
检查点 step=0，后续 ['normalize']，值 {'name': ' apple '}
调试事件 checkpoint，超步 0
任务开始 normalize，触发来源 ('branch:to:normalize',)
调试事件 task，超步 1
任务结束 normalize，错误 None，中断 []
调试事件 task_result，超步 1
检查点 step=1，后续 ['confirm']，值 {'name': 'APPLE'}
调试事件 checkpoint，超步 1
任务开始 confirm，触发来源 ('branch:to:confirm',)
调试事件 task，超步 2
任务结束 confirm，错误 None，中断 [{'question': '确认商品名？', 'name': 'APPLE'}]
调试事件 task_result，超步 2
恢复运行
检查点 step=1，后续 ['confirm']，值 {'name': 'APPLE'}
调试事件 checkpoint，超步 1
任务开始 confirm，触发来源 ('branch:to:confirm',)
调试事件 task，超步 2
任务结束 confirm，错误 None，中断 []
调试事件 task_result，超步 2
检查点 step=2，后续 []，值 {'name': 'APPLE', 'result': 'APPLE 已确认'}
调试事件 checkpoint，超步 2
最终状态 {'name': 'APPLE', 'result': 'APPLE 已确认'}
```

首次运行时，`normalize` 完成后保存了 `name="APPLE"`，检查点显示下一步是 `confirm`。`confirm` 暂停时，任务的 `error` 是 `None`，审批问题出现在 `interrupts`。恢复时 `confirm` 再启动一次，`normalize` 只运行过一次。最后的快照带上了 `result`，`next` 变为空。 [检查点与任务流](https://docs.langchain.com/oss/python/langgraph/streaming#checkpoints)

### 调用事件

以一次加一为例。想看运行中的 State，可以订阅 `astream()` 的 `values` 和 `updates`。想观察 `increment` 何时被调用、何时产出数据、何时结束，可以用 `astream_events()` 看 Runnable 生命周期。

【输入 3】→【increment 运行并返回更新】→【输出 4】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-stream-events.png" alt="运行一次加一节点的 LangGraph 拓扑">
</p>

| API | 读取内容 | 适用场景 |
| --- | --- | --- |
| `astream(..., version="v2")` | 按 `stream_mode` 选择图的状态、消息或进度。 | 给页面转发正文、进度和节点更新。 |
| `astream_events(..., version="v2")` | 用 `async for` 读取 Runnable 事件，每条带 `event`、`name`、`data` 和运行 ID。 | 跟踪节点、模型或工具的调用过程，可用 `include_names` 过滤。 |
| `astream_events(..., version="v3")` | 先 `await` 得到运行流对象，再订阅 `stream.values` 等投影。 | 从同一次运行分别读取状态、消息等数据。 |

```python
import asyncio
from collections.abc import AsyncIterable
from typing import TypedDict

from langgraph.graph import END, START, StateGraph
from langgraph.stream.transformers import UpdatesTransformer


class NumberState(TypedDict):
    number: int


def increment(state: NumberState) -> NumberState:
    return {"number": state["number"] + 1}


async def print_projection(label: str, projection: AsyncIterable[dict]) -> None:
    async for item in projection:
        print(label, item)


async def main() -> None:
    builder = StateGraph(NumberState)
    builder.add_node("increment", increment)
    builder.add_edge(START, "increment")
    builder.add_edge("increment", END)
    graph = builder.compile()

    print("Runnable 事件 v2")
    # 按节点名过滤。parent_ids 记录父调用链，示例只打印长度。
    async for event in graph.astream_events(
        {"number": 3}, version="v2", include_names=["increment"]
    ):
        print(
            f"  {event['event']} {event['name']}，父级数 {len(event['parent_ids'])}，"
            f"数据 {event['data']}"
        )

    # v3 默认提供 values。用 UpdatesTransformer 启用额外的 updates 投影。
    async with await graph.astream_events(
        {"number": 3}, version="v3", transformers=[UpdatesTransformer]
    ) as stream:
        # 同时订阅两个投影。节点更新只包含增量，快照包含该时刻的完整状态。
        async with asyncio.TaskGroup() as consumers:
            consumers.create_task(print_projection("v3 状态快照", stream.values))
            consumers.create_task(print_projection("v3 节点更新", stream.updates))
        # 当前安装的 1.2.24 通过 output() 取得异步流的最终输出。
        print("v3 最终结果", await stream.output())


if __name__ == "__main__":
    asyncio.run(main())
```

```text
Runnable 事件 v2
  on_chain_start increment，父级数 1，数据 {'input': {'number': 3}}
  on_chain_stream increment，父级数 1，数据 {'chunk': {'number': 4}}
  on_chain_end increment，父级数 1，数据 {'output': {'number': 4}}
v3 状态快照 {'number': 3}
v3 节点更新 {'increment': {'number': 4}}
v3 状态快照 {'number': 4}
v3 最终结果 {'number': 4}
```

v2 的 `parent_ids` 用于追溯父级调用。这个例子只保留 `increment` 的事件，父级是外层图。`on_chain_stream` 的 `data["chunk"]` 是这个 Runnable 产出的片段，在这里是节点返回的字典。

v3 示例按项目中的 LangGraph 1.2.24 编写，用 `UpdatesTransformer` 开启 `stream.updates`，用 `await stream.output()` 读取最终输出。两个投影同时消费，打印先后可能交错。`astream_events` 的 v1 已标记弃用，v3 在本示例版本中属于实验接口。 [Runnable 事件](https://reference.langchain.com/python/langchain-core/runnables/base/Runnable/astream_events) · [LangGraph 事件流](https://docs.langchain.com/oss/python/langgraph/event-streaming)

### 服务端流式输出

以第十章的本地审核图为例。SDK 一边消费 Agent Server 的事件，一边识别待答问题。每收到一次中断，就用同一线程发起下一次恢复运行。

【SDK 创建线程】→【runs.stream 接收事件】→【显示审核问题】→【同线程继续并读取结果】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-production-server-review.png" alt="本地 Agent Server 的审核图拓扑">
</p>

先按第十章「本地部署」启动服务，下面脚本使用同一个 `review` 图。

```python
from collections.abc import Iterable

from langgraph_sdk import get_sync_client


def consume(events: Iterable) -> None:
    for chunk in events:
        if chunk.event != "updates":
            continue
        # 中断问题和节点输出都是 updates。前端收到问题后可以渲染表单。
        update = chunk.data
        for pending in update.get("__interrupt__", []):
            print("待回答", pending["value"]["question"])
        if "review_draft" in update:
            print("审核结果", update["review_draft"]["summary"])


if __name__ == "__main__":
    client = get_sync_client(url="http://127.0.0.1:2024", api_key=None)
    thread_id = client.threads.create()["thread_id"]

    consume(client.runs.stream(
        thread_id, "review", input={"topic": "LangGraph"}, stream_mode="updates"
    ))
    # 每次提交答案都会沿用同一线程，并再次消费这一轮的事件。
    for answer in ("流式学习记录", "核对 SDK 输出", True):
        consume(client.runs.stream(
            thread_id, "review", command={"resume": answer}, stream_mode="updates"
        ))
```

```text
待回答 请输入标题
待回答 请输入备注
待回答 是否批准预览
审核结果 已批准《流式学习记录》／核对 SDK 输出
```

| 应用要展示的内容 | 从哪里取 |
| --- | --- |
| 模型逐段输出的正文 | 订阅 `messages`，从相应事件读取消息块。 |
| 业务阶段或进度 | 订阅 `custom`，使用节点写出的业务字段。 |
| 审核问题 | 从 `updates` 事件里的 `__interrupt__` 读取，提交答案走恢复请求。 |

如果断开的是 SSE 连接，支持续传的线程流可用最后的事件 ID 重新订阅。这个操作接回已有流。只有用户真的提交审核答案时，才发带 `command={"resume": ...}` 的新运行。 [Agent Server Streaming API](https://docs.langchain.com/langsmith/streaming)

## 八、子图与跨图路由

### 嵌入子图

以生成文本标签为例。父图先调用一个计数流程，再调用一个格式化流程。计数子图使用自己的一套字段，格式化子图与父图共享字段。

【输入文本】→【call_counter 调用计数子图】→【label_text 调用标签子图】→【带词数的标签】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-subgraph-embedding.png" alt="计数子图和标签子图在父图中的拓扑">
</p>

| 嵌入方式 | 适用场景 | 示例中的数据传递 |
| --- | --- | --- |
| 在普通节点内调用 `child.invoke(...)` | 父子图字段不同，或需要转换数据。 | 包装节点把父图的 `text` 传给子图的 `content`，再把 `words` 映射回 `word_count`。 |
| 用 `add_node("节点名", compiled_child)` 注册子图 | 父子图可用同名字段传递输入和结果。 | 标签子图读取 `text` 与 `word_count`，把 `label` 写回父图。 |

```python
from typing import NotRequired, TypedDict

from langgraph.graph import END, START, StateGraph


class CounterState(TypedDict):
    content: str
    words: NotRequired[int]


class LabelState(TypedDict):
    text: str
    word_count: int
    label: NotRequired[str]


class ParentState(TypedDict):
    text: str
    word_count: NotRequired[int]
    label: NotRequired[str]


def count_words(state: CounterState) -> dict[str, int]:
    return {"words": len(state["content"].split())}


def format_label(state: LabelState) -> dict[str, str]:
    return {"label": f"{state['text']}（{state['word_count']} 词）"}


if __name__ == "__main__":
    counter_builder = StateGraph(CounterState)
    counter_builder.add_node("count_words", count_words)
    counter_builder.add_edge(START, "count_words")
    counter_builder.add_edge("count_words", END)
    counter = counter_builder.compile()

    label_builder = StateGraph(LabelState)
    label_builder.add_node("format_label", format_label)
    label_builder.add_edge(START, "format_label")
    label_builder.add_edge("format_label", END)
    labeler = label_builder.compile()

    def call_counter(state: ParentState) -> dict[str, int]:
        # 子图只收到 content。包装节点把返回的 words 映射回父图的 word_count。
        result = counter.invoke({"content": state["text"]})
        return {"word_count": result["words"]}

    parent_builder = StateGraph(ParentState)
    parent_builder.add_node("call_counter", call_counter)
    # 两张图共享 text、word_count 和 label，可以直接把编译后的子图作为节点。
    parent_builder.add_node("label_text", labeler)
    parent_builder.add_edge(START, "call_counter")
    parent_builder.add_edge("call_counter", "label_text")
    parent_builder.add_edge("label_text", END)
    graph = parent_builder.compile()

    # get_subgraphs() 枚举可发现的子图。这里打印父图里的节点名。
    print("子图节点", sorted(name for name, _ in graph.get_subgraphs()))
    print("结果", graph.invoke({"text": "LangGraph 示例"}))
```

```text
子图节点 ['call_counter', 'label_text']
结果 {'text': 'LangGraph 示例', 'word_count': 2, 'label': 'LangGraph 示例（2 词）'}
```

`get_subgraphs()` 枚举的是父图中可发现的子图，示例打印了对应的父图节点名。图示用 `get_graph(xray=True)` 展开可发现的子图，所以能看到 `count_words` 和 `format_label`。运行结果里只有父图定义的业务字段，`content` 和 `words` 留在计数子图里。 [LangGraph 子图嵌入](https://docs.langchain.com/oss/python/langgraph/use-subgraphs#define-subgraph-communication)

### 中断与恢复

以清理文本为例。子图先去掉两端空白，再停下来询问句末标点。调用方只运行父图，也能收到子图发出的问题。

【父图进入 clean_text】→【子图 strip_text 清理空白】→【add_punctuation 等待标点】→【父图收到完整文本】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-subgraph-interrupt.png" alt="展开文本清理子图后的 LangGraph 拓扑">
</p>

| 想查看或操作什么 | 入口 | 本例的结果 |
| --- | --- | --- |
| 父图停在什么位置 | `graph.get_state(config)` | `next` 是 `('clean_text',)`，父图还在等子图完成。 |
| 子图里面停在什么位置 | `graph.get_state(config, subgraphs=True)`，再取子任务的 `state` | `next` 是 `('add_punctuation',)`，子图快照已保存去掉空白的文本。 |
| 子图执行历史 | 用子任务返回的配置调用 `graph.get_state_history(child_config)` | 能看到 `strip_text` 前后的状态。 |
| 提交标点并继续 | 对父图调用 `graph.invoke(Command(resume="！"), config=config)` | LangGraph 把回复转交给内部等待的节点。 |

```python
from typing import TypedDict

from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph
from langgraph.types import Command, StateSnapshot, interrupt


class TextState(TypedDict):
    text: str


def strip_text(state: TextState) -> TextState:
    print("执行 strip_text")
    return {"text": state["text"].strip()}


def add_punctuation(state: TextState) -> TextState:
    print("进入 add_punctuation")
    punctuation = interrupt({"question": "请输入句末标点", "text": state["text"]})
    return {"text": state["text"] + punctuation}


if __name__ == "__main__":
    child_builder = StateGraph(TextState)
    child_builder.add_node("strip_text", strip_text)
    child_builder.add_node("add_punctuation", add_punctuation)
    child_builder.add_edge(START, "strip_text")
    child_builder.add_edge("strip_text", "add_punctuation")
    child_builder.add_edge("add_punctuation", END)
    # 默认策略继承父图的 checkpointer，当前这次子图调用可以中断并恢复。
    child = child_builder.compile()

    parent_builder = StateGraph(TextState)
    parent_builder.add_node("clean_text", child)
    parent_builder.add_edge(START, "clean_text")
    parent_builder.add_edge("clean_text", END)
    graph = parent_builder.compile(checkpointer=InMemorySaver())
    config: RunnableConfig = {"configurable": {"thread_id": "subgraph-review"}}

    paused = graph.invoke({"text": " LangGraph 真有意思 "}, config=config, version="v2")
    print("父图收到中断", paused.interrupts[0].value)
    parent_snapshot = graph.get_state(config)
    print("父图快照", parent_snapshot.values, "后续", parent_snapshot.next)

    # 普通快照的任务 state 里存放子图配置，包含 thread_id 和 checkpoint_ns。
    child_task = next(task for task in parent_snapshot.tasks if task.name == "clean_text")
    child_config = child_task.state
    assert isinstance(child_config, dict)
    parent_location = parent_snapshot.config["configurable"]
    child_location = child_config["configurable"]
    print(f"父图线程 {parent_location['thread_id']} 命名空间 {parent_location['checkpoint_ns']!r}")
    # 任务 ID 每次运行会变，打印时只保留固定的节点名。
    namespace_prefix = child_location["checkpoint_ns"].split(":", 1)[0]
    print(f"子图线程 {child_location['thread_id']} 命名空间 {namespace_prefix}:<任务 ID>")

    expanded = graph.get_state(config, subgraphs=True)
    child_snapshot = next(task.state for task in expanded.tasks if task.name == "clean_text")
    assert isinstance(child_snapshot, StateSnapshot)
    print("子图快照", child_snapshot.values, "后续", child_snapshot.next)
    for snapshot in graph.get_state_history(child_config):
        step = snapshot.metadata.get("step") if snapshot.metadata else None
        print("子图历史", step, snapshot.values, snapshot.next)

    # 恢复入口还是父图，沿用原 thread_id，框架会把回复转发到等待中的子图节点。
    resumed = graph.invoke(Command(resume="！"), config=config, version="v2")
    print("恢复结果", resumed.value["text"])
```

```text
执行 strip_text
进入 add_punctuation
父图收到中断 {'question': '请输入句末标点', 'text': 'LangGraph 真有意思'}
父图快照 {'text': ' LangGraph 真有意思 '} 后续 ('clean_text',)
父图线程 subgraph-review 命名空间 ''
子图线程 subgraph-review 命名空间 clean_text:<任务 ID>
子图快照 {'text': 'LangGraph 真有意思'} 后续 ('add_punctuation',)
子图历史 1 {'text': 'LangGraph 真有意思'} ('add_punctuation',)
子图历史 0 {'text': ' LangGraph 真有意思 '} ('strip_text',)
子图历史 -1 {} ('__start__',)
进入 add_punctuation
恢复结果 LangGraph 真有意思！
```

这个父子图共用 `thread_id="subgraph-review"`。父图用空字符串作为 `checkpoint_ns`，子图使用类似 `clean_text:<任务 ID>` 的命名空间。只需要在入口设置一次 `thread_id`，框架会为子图分配命名空间。查看子图历史时才使用子任务提供的配置，给中断提交答案时沿用原来的父图配置。

日志中 `strip_text` 只执行一次，`add_punctuation` 恢复时从开头再执行一次。如果子图是在包装节点里通过 `child.invoke(...)` 调用的，恢复时外层包装节点也会从开头运行，其中位于子图调用前的代码会再执行。 [查看子图状态](https://docs.langchain.com/oss/python/langgraph/use-subgraphs#view-subgraph-state) · [子图中断恢复](https://docs.langchain.com/oss/python/langgraph/interrupts#using-with-subgraphs-called-as-functions)

### 子图持久化

给子图一个私有访问计数。线程 A 提交苹果后再提交香蕉，线程 B 只提交梨。父图只回显子图返回的次数，第二次能否从 1 加到 2 取决于子图的检查点策略。

【父图收到商品】→【run_child 使用空字典调用子图】→【count_visit 增加私有计数】→【父图回显次数】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-subgraph-persistence.png" alt="父图通过 run_child 调用子图的拓扑">
</p>

| 子图的 `checkpointer` | 保存范围 | 线程 A 的两次结果 |
| --- | --- | --- |
| `None`（默认） | 继承父图的 Checkpointer。每次新调用有自己的检查点，能恢复该次尚未完成的调用。 | `1、1` |
| `True` | 同一线程、同一子图命名空间内跨调用保留状态。 | `1、2` |
| `False` | 关闭子图自身的检查点，该子图的执行位置无法用检查点恢复。 | `1、1` |

```python
from typing import NotRequired, TypedDict

from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph


class ChildState(TypedDict, total=False):
    visits: int


class ParentState(TypedDict):
    item: str
    observed_visits: NotRequired[int]


def count_visit(state: ChildState) -> ChildState:
    return {"visits": state.get("visits", 0) + 1}


if __name__ == "__main__":
    child_builder = StateGraph(ChildState)
    child_builder.add_node("count_visit", count_visit)
    child_builder.add_edge(START, "count_visit")
    child_builder.add_edge("count_visit", END)

    policies = (("per-invocation", None), ("per-thread", True), ("stateless", False))
    for label, mode in policies:
        # None 继承父图检查点，每次调用有独立历史。True 保留线程内历史，False 关闭子图检查点。
        child = child_builder.compile(checkpointer=mode)

        def run_child(state: ParentState) -> dict[str, int]:
            # 子图输入为空，visits 只能来自子图自己的检查点。父图仅记录结果供观察。
            result = child.invoke({})
            return {"observed_visits": result["visits"]}

        parent_builder = StateGraph(ParentState)
        parent_builder.add_node("run_child", run_child)
        parent_builder.add_edge(START, "run_child")
        parent_builder.add_edge("run_child", END)
        parent = parent_builder.compile(checkpointer=InMemorySaver())

        print(label)
        for thread_id, item in (("A", "苹果"), ("A", "香蕉"), ("B", "梨")):
            config: RunnableConfig = {"configurable": {"thread_id": thread_id}}
            result = parent.invoke({"item": item}, config=config)
            print(f"  线程 {thread_id} / {item} → 子图访问 {result['observed_visits']} 次")
```

```text
per-invocation
  线程 A / 苹果 → 子图访问 1 次
  线程 A / 香蕉 → 子图访问 1 次
  线程 B / 梨 → 子图访问 1 次
per-thread
  线程 A / 苹果 → 子图访问 1 次
  线程 A / 香蕉 → 子图访问 2 次
  线程 B / 梨 → 子图访问 1 次
stateless
  线程 A / 苹果 → 子图访问 1 次
  线程 A / 香蕉 → 子图访问 1 次
  线程 B / 梨 → 子图访问 1 次
```

父图在三组实验中都启用了 Checkpointer。子图输入始终是 `{}`，所以第二次调用读到的旧 `visits` 来自子图自己的检查点。即使在 `True` 模式，切换到线程 B 后也会从 1 开始。`None` 和 `False` 在这个计数实验中输出相同，是否能恢复一次尚未完成的子图调用，要看子图有没有保存检查点。 [子图持久化模式](https://docs.langchain.com/oss/python/langgraph/use-subgraphs#subgraph-persistence)

### 命名空间

在同一个购物线程里分别记水果和蔬菜。两个父图节点复用同一个有记忆的子图，各自把对应商品交给它处理。

【同一购物线程】→【remember_fruit 记录水果 / remember_vegetable 记录蔬菜】→【读取各自的历史】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-subgraph-namespaces.png" alt="水果和蔬菜两个独立父图节点的拓扑">
</p>

```python
from typing import NotRequired, TypedDict

from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph


class ChildState(TypedDict):
    item: str
    history: NotRequired[list[str]]


class ParentState(TypedDict):
    fruit: str
    vegetable: str
    fruit_history: NotRequired[list[str]]
    vegetable_history: NotRequired[list[str]]


def remember_item(state: ChildState) -> dict[str, list[str]]:
    return {"history": [*state.get("history", []), state["item"]]}


if __name__ == "__main__":
    child_builder = StateGraph(ChildState)
    child_builder.add_node("remember_item", remember_item)
    child_builder.add_edge(START, "remember_item")
    child_builder.add_edge("remember_item", END)
    persistent_child = child_builder.compile(checkpointer=True)

    def remember_fruit(state: ParentState) -> dict[str, list[str]]:
        result = persistent_child.invoke({"item": state["fruit"]})
        return {"fruit_history": result["history"]}

    def remember_vegetable(state: ParentState) -> dict[str, list[str]]:
        result = persistent_child.invoke({"item": state["vegetable"]})
        return {"vegetable_history": result["history"]}

    separate_builder = StateGraph(ParentState)
    # 每类数据在固定的父图节点中调用子图，per-thread 历史按父节点的命名空间保存。
    separate_builder.add_node("remember_fruit", remember_fruit)
    separate_builder.add_node("remember_vegetable", remember_vegetable)
    separate_builder.add_edge(START, "remember_fruit")
    separate_builder.add_edge(START, "remember_vegetable")
    separate_builder.add_edge("remember_fruit", END)
    separate_builder.add_edge("remember_vegetable", END)
    separate_parent = separate_builder.compile(checkpointer=InMemorySaver())

    config: RunnableConfig = {"configurable": {"thread_id": "shopping"}}
    # 两轮使用同一线程。两条子图历史仍由各自的父图节点定位。
    for fruit, vegetable in (("苹果", "白菜"), ("香蕉", "萝卜")):
        result = separate_parent.invoke({"fruit": fruit, "vegetable": vegetable}, config=config)
        print("水果", result["fruit_history"], "蔬菜", result["vegetable_history"])
```

```text
水果 ['苹果'] 蔬菜 ['白菜']
水果 ['苹果', '香蕉'] 蔬菜 ['白菜', '萝卜']
```

第二轮水果分支只有「苹果、香蕉」，蔬菜分支只有「白菜、萝卜」。除了 `thread_id`，子图的检查点还按 `checkpoint_ns` 定位。用不同的父图节点调用子图，能让两份历史各自保存。若在同一个父图节点里多次调用同一份 `checkpointer=True` 的子图，这些调用可能竞争同一命名空间。独立任务可以使用默认的按调用持久化，需要跨轮记忆的分支可以各用一个固定的父图节点。 [子图命名空间隔离](https://docs.langchain.com/oss/python/langgraph/use-subgraphs#per-thread)

### 子图流式输出

把对话逻辑放在子图中。第一轮报名字，第二轮问是否还记得。父图的流既展示子图 `reply` 的更新，也展示整个 `dialogue` 节点完成时的更新。

【父图 dialogue 接收消息】→【子图 reply 读取历史并流式生成答复】→【结果写回父图】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-subgraph-streaming.png" alt="对话子图的 LangGraph 拓扑">
</p>

```python
from langchain_core.language_models.fake_chat_models import FakeListChatModel
from langchain_core.messages import HumanMessage
from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, MessagesState, StateGraph


def reply(state: MessagesState) -> dict:
    # 父图和子图使用同一个 messages 通道，add_messages 会合并两轮的消息。
    user_messages = [message.text for message in state["messages"] if isinstance(message, HumanMessage)]
    # 第二轮只收到新问题，姓名仍可从第一条已保存的 HumanMessage 中读到。
    name = user_messages[0].removeprefix("我叫").rstrip("。")
    # 这里由 Python 根据历史构造响应，FakeListChatModel 负责模拟消息分片。
    answer = f"你好，{name}。" if len(user_messages) == 1 else f"记得你，{name}。"
    model = FakeListChatModel(responses=[answer])
    return {"messages": [model.invoke(state["messages"])]}


def build_graph():
    child = StateGraph(MessagesState)
    child.add_node("reply", reply)
    child.add_edge(START, "reply")
    child.add_edge("reply", END)

    parent = StateGraph(MessagesState)
    # 默认的子图配置继承父图的 checkpointer。父图负责保存两轮对话的消息历史。
    parent.add_node("dialogue", child.compile())
    parent.add_edge(START, "dialogue")
    parent.add_edge("dialogue", END)
    return parent.compile(checkpointer=InMemorySaver())


def main() -> None:
    graph = build_graph()
    config: RunnableConfig = {"configurable": {"thread_id": "streaming-chat"}}

    for question in ("我叫小黄。", "你还记得我吗？"):
        chunks = []
        print(f"用户：{question}")
        for part in graph.stream(
            {"messages": [HumanMessage(content=question)]},
            config,
            stream_mode=["updates", "messages"],
            subgraphs=True,
            version="v2",
        ):
            # v2 把事件来源放在 ns。空元组是父图，子图的路径包含节点名和任务 ID。
            namespace = "/".join(item.split(":", 1)[0] for item in part["ns"]) or "父图"
            if part["type"] == "updates":
                print(f"  [{namespace}] 更新节点 {', '.join(part['data'])}")
            elif part["type"] == "messages" and part["ns"]:
                message, metadata = part["data"]
                if metadata.get("langgraph_node") == "reply" and message.text:
                    chunks.append(message.text)
        print(f"助手：{''.join(chunks)}")


if __name__ == "__main__":
    main()
```

```text
用户：我叫小黄。
  [dialogue] 更新节点 reply
  [父图] 更新节点 dialogue
助手：你好，小黄。
用户：你还记得我吗？
  [dialogue] 更新节点 reply
  [父图] 更新节点 dialogue
助手：记得你，小黄。
```

| 收到的事件 | 如何辨认 |
| --- | --- |
| 子图内 `reply` 的状态更新 | `type` 是 `updates`，`ns` 带有 `dialogue:<任务 ID>` 路径。 |
| 父图收到 `dialogue` 节点的更新 | `type` 是 `updates`，`ns` 是空元组。 |
| 需要展示的答复片段 | `type` 是 `messages`，来自子图，且元数据的 `langgraph_node` 为 `reply`。 |

从父图传 `subgraphs=True` 才能一起订阅子图内部的事件。第二轮记得名字，是因为父子图共享 `messages`，父图的 Checkpointer 保存了同一个线程的对话。子图使用默认的按调用持久化。 [流式读取子图](https://docs.langchain.com/oss/python/langgraph/streaming#subgraph-outputs)

### 跨图路由

以工单分流为例。子图评估分数，达到 60 分时交给父图的自动通过节点，低于 60 分时交给人工复核节点，同时把评估记录写入父图。

【工单分数】→【assess 子图评估】→【父图 auto_accept 自动通过 / manual_review 人工复核】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-subgraph-parent-command.png" alt="子图评估后跳到父图两个处理节点的拓扑">
</p>

| 配置 | 在本例中的作用 |
| --- | --- |
| `graph=Command.PARENT` | 把命令发给最近一层父图。 |
| `goto=destination` | 指定父图中实际执行的节点，目的地必须在这一层注册。 |
| `update={"trace": [...]}` | 更新父图的 `trace`，父图的列表 reducer 把它接到已有记录后面。 |
| `destinations=(...)` | 在拓扑图上标出可能的目的地。运行时选哪一个由 `goto` 决定。 |

```python
from operator import add
from typing import Annotated, NotRequired, TypedDict

from langgraph.graph import END, START, StateGraph
from langgraph.types import Command


class ReviewState(TypedDict):
    score: int
    # Command.PARENT 写入共享字段时，父图用 reducer 合并新旧记录。
    trace: Annotated[list[str], add]
    summary: NotRequired[str]


def choose_parent_route(state: ReviewState) -> Command:
    # goto 指定父图的节点名，子图内只负责评估。
    destination = "auto_accept" if state["score"] >= 60 else "manual_review"
    # goto 和 update 由父图接收。目标节点通过父图的 destinations 声明给绘图工具。
    return Command(graph=Command.PARENT, goto=destination, update={"trace": ["子图已评估"]})


def auto_accept(state: ReviewState) -> dict:
    return {"summary": f"{state['score']} 分自动通过", "trace": ["父图已通过"]}


def manual_review(state: ReviewState) -> dict:
    return {"summary": f"{state['score']} 分进入人工复核", "trace": ["父图已转交复核"]}


def build_graph():
    child = StateGraph(ReviewState)
    child.add_node("choose_parent_route", choose_parent_route)
    child.add_edge(START, "choose_parent_route")

    parent = StateGraph(ReviewState)
    # destinations 用于绘图。实际由 Command.goto 调度，无需从子图添加固定出边。
    parent.add_node("assess", child.compile(), destinations=("manual_review", "auto_accept"))
    parent.add_node("manual_review", manual_review)
    parent.add_node("auto_accept", auto_accept)
    parent.add_edge(START, "assess")
    parent.add_edge("manual_review", END)
    parent.add_edge("auto_accept", END)
    return parent.compile()


def main() -> None:
    graph = build_graph()
    for score in (80, 40):
        result = graph.invoke({"score": score, "trace": ["父图已接单"]})
        print(result["summary"])
        print(f"  {' → '.join(result['trace'])}")


if __name__ == "__main__":
    main()
```

```text
80 分自动通过
  父图已接单 → 子图已评估 → 父图已通过
40 分进入人工复核
  父图已接单 → 子图已评估 → 父图已转交复核
```

两条结果都按「父图接单 → 子图评估 → 父图处理」保留记录。`assess` 的后续由命令决定。如果同时给它添加固定出边，固定边也会执行。 [Command 跨图路由](https://docs.langchain.com/oss/python/langgraph/graph-api#graph)

## 九、工作流实战

### 工作流选型

选工作流时先看三件事。前后步骤是否依赖，任务数量建图时能否确定，以及中间结果是否需要反馈回上游。

| 任务特征 | 模式 | 本章场景 |
| --- | --- | --- |
| 后一步需要前一步的产出 | 提示词链 | 生成学习步骤，检查编号，再润色。 |
| 有几项固定且互不依赖的检查 | 并行化 | 同时检查标题和正文，汇总问题。 |
| 每次请求只需一个专用处理流程 | 路由 | 把咨询分为退货、问价和其他。 |
| 运行时才能确定要做几份工作 | 编排器与工作节点 | 生成报告计划，按章节派工。 |
| 产出需要根据反馈反复修改 | 评估器与优化器 | 检查草稿是否包含注意事项，达标或达到上限时结束。 |
| 下一步行动依赖模型的判断和工具结果 | Agent | 第六章的 ReAct 示例根据库存决定是否询价。 |

下面的示例在本地用规则、模板或假模型模拟业务步骤，可以先把分支、轮次和状态更新跑清楚。 [LangGraph 工作流与 Agent](https://docs.langchain.com/oss/python/langgraph/workflows-agents)

### 提示词链

以编写学习步骤为例。先根据主题起草，检查草稿有没有编号。已有编号时直接润色，缺少编号时先把原草稿放入重写提示词。

【学习主题】→【draft_step 起草】→【检查编号，必要时 rewrite】→【polish 润色】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-workflow-prompt-chain.png" alt="起草、检查编号和润色的 LangGraph 拓扑">
</p>

```python
from typing import Literal, NotRequired, TypedDict

from langchain_core.language_models.fake_chat_models import FakeListChatModel
from langchain_core.prompts import ChatPromptTemplate
from langgraph.graph import END, START, StateGraph


class LessonState(TypedDict):
    topic: str
    draft: NotRequired[str]
    result: NotRequired[str]


DRAFT_PROMPT = ChatPromptTemplate.from_template("为『{topic}』写一条学习步骤，以数字编号开头。")
REWRITE_PROMPT = ChatPromptTemplate.from_template("给这条步骤加上数字编号：{draft}")


def draft_step(state: LessonState) -> dict[str, str]:
    topic = state["topic"]
    # 固定两种响应，便于观察同一份提示词得到的草稿可能通过检查，也可能需要重写。
    response = f"1. 了解{topic}" if topic == "流式输出" else f"了解{topic}"
    model = FakeListChatModel(responses=[response])
    draft = (DRAFT_PROMPT | model).invoke({"topic": topic}).text
    return {"draft": draft}


def check_draft(state: LessonState) -> Literal["polish", "rewrite"]:
    # 条件边只负责决定下一个节点。格式合格时跳过重写步骤。
    return "polish" if state["draft"].startswith("1. ") else "rewrite"


def rewrite(state: LessonState) -> dict[str, str]:
    # 把上一步的草稿放进第二个提示词，演示链条上的数据传递。
    model = FakeListChatModel(responses=[f"1. {state['draft']}"])
    draft = (REWRITE_PROMPT | model).invoke({"draft": state["draft"]}).text
    return {"draft": draft}


def polish(state: LessonState) -> dict[str, str]:
    return {"result": f"{state['draft']}，并动手运行一个例子。"}


if __name__ == "__main__":
    builder = StateGraph(LessonState)
    builder.add_node("draft_step", draft_step)
    builder.add_node("rewrite", rewrite)
    builder.add_node("polish", polish)
    builder.add_edge(START, "draft_step")
    builder.add_conditional_edges("draft_step", check_draft)
    builder.add_edge("rewrite", "polish")
    builder.add_edge("polish", END)
    graph = builder.compile()

    for topic in ("流式输出", "子图"):
        print(f"主题：{topic}")
        for update in graph.stream({"topic": topic}, stream_mode="updates"):
            for node, changes in update.items():
                print(f"  {node} → {changes}")
```

```text
主题：流式输出
  draft_step → {'draft': '1. 了解流式输出'}
  polish → {'result': '1. 了解流式输出，并动手运行一个例子。'}
主题：子图
  draft_step → {'draft': '了解子图'}
  rewrite → {'draft': '1. 了解子图'}
  polish → {'result': '1. 了解子图，并动手运行一个例子。'}
```

「流式输出」的草稿符合编号要求，直接执行 `polish`。「子图」多走一次 `rewrite`。两条路径都把更新后的 `draft` 传给润色节点，每一步的输入可以在状态里检查。此处检查的是示例约定的 `1. ` 开头。如果业务允许不同编号格式，检查条件要按实际格式定义。 [提示词链](https://docs.langchain.com/oss/python/langgraph/workflows-agents#prompt-chaining)

### 并行检查

以文档初审为例。标题是否为空、正文是否达到长度要求可以独立判断。两项都检查完，汇总节点再一次性列出需要修改的地方。

【文档】→【check_title 检查标题 / check_body 检查正文】→【aggregate 汇总】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-workflow-parallel-review.png" alt="并行检查标题和正文的 LangGraph 拓扑">
</p>

```python
from typing import NotRequired, TypedDict

from langgraph.graph import END, START, StateGraph


class DocumentState(TypedDict):
    title: str
    body: str
    title_issue: NotRequired[str]
    body_issue: NotRequired[str]
    result: NotRequired[str]


def check_title(state: DocumentState) -> dict[str, str]:
    issue = "标题不能为空" if not state["title"].strip() else ""
    return {"title_issue": issue}


def check_body(state: DocumentState) -> dict[str, str]:
    issue = "正文至少需要 10 个字符" if len(state["body"].strip()) < 10 else ""
    return {"body_issue": issue}


def aggregate(state: DocumentState) -> dict[str, str]:
    # 汇总时按业务要求指定顺序，分支在控制台出现的先后不影响最终结果。
    issues = [issue for issue in (state["title_issue"], state["body_issue"]) if issue]
    return {"result": "通过" if not issues else "待修改：" + "、".join(issues)}


if __name__ == "__main__":
    builder = StateGraph(DocumentState)
    # 两个并行节点分别更新不同的字段，避免在同一个超步写入同一字段。
    builder.add_node("check_title", check_title)
    builder.add_node("check_body", check_body)
    builder.add_node("aggregate", aggregate)
    builder.add_edge(START, "check_title")
    builder.add_edge(START, "check_body")
    # 列表表示等待列表中的所有节点完成，再执行一次 aggregate。
    builder.add_edge(["check_title", "check_body"], "aggregate")
    builder.add_edge("aggregate", END)
    graph = builder.compile()

    for sample in (
        {"title": "LangGraph 学习笔记", "body": "一张图可以同时运行多个节点。"},
        {"title": " ", "body": "示例"},
    ):
        print(f"检查文档：{sample['title'].strip() or '（空标题）'}")
        for update in graph.stream(sample, stream_mode="updates"):
            print(f"  {update}")
```

```text
检查文档：LangGraph 学习笔记
  {'check_body': {'body_issue': ''}}
  {'check_title': {'title_issue': ''}}
  {'aggregate': {'result': '通过'}}
检查文档：（空标题）
  {'check_body': {'body_issue': '正文至少需要 10 个字符'}}
  {'check_title': {'title_issue': '标题不能为空'}}
  {'aggregate': {'result': '待修改：标题不能为空、正文至少需要 10 个字符'}}
```

建图时已经确定两个分支。标题和正文分别写 `title_issue` 与 `body_issue`，不会在同一超步争写字段。`add_edge(["check_title", "check_body"], "aggregate")` 等两个分支都完成再汇总。示例输出是一次实跑的更新顺序，最终问题按 `aggregate` 指定的业务顺序排列。 [并行化](https://docs.langchain.com/oss/python/langgraph/workflows-agents#parallelization)

### 意图路由

以客服分类为例。先根据问题返回 `refund`、`price`、`other` 三种业务意图之一，再交给相应处理节点。

【用户问题】→【classify 生成并校验意图】→【退货 / 问价 / 其他处理】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-workflow-intent-routing.png" alt="按客服意图选择处理节点的 LangGraph 拓扑">
</p>

```python
from typing import Literal, NotRequired, TypedDict

from langgraph.graph import END, START, StateGraph
from pydantic import BaseModel, ValidationError


class RouteDecision(BaseModel):
    intent: Literal["refund", "price", "other"]


class SupportState(TypedDict):
    question: str
    intent: NotRequired[Literal["refund", "price", "other"]]
    reply: NotRequired[str]


def classify(state: SupportState) -> dict[str, str]:
    question = state["question"]
    # 用关键词模拟一个返回 JSON 的分类模型，Pydantic 校验类别后再写入状态。
    if "退货" in question:
        raw = '{"intent": "refund"}'
    elif "多少钱" in question:
        raw = '{"intent": "price"}'
    else:
        raw = '{"intent": "other"}'
    return {"intent": RouteDecision.model_validate_json(raw).intent}


def select_route(state: SupportState) -> Literal["refund", "price", "other"]:
    # 返回业务意图。条件边的映射表负责把它转换为节点名。
    return state["intent"]


def handle_refund(state: SupportState) -> dict[str, str]:
    return {"reply": "请打开订单详情，选择‘申请退货’。"}


def handle_price(state: SupportState) -> dict[str, str]:
    return {"reply": "演示商品的标价是 99 元。"}


def handle_other(state: SupportState) -> dict[str, str]:
    return {"reply": "请提供商品名称和问题详情。"}


if __name__ == "__main__":
    builder = StateGraph(SupportState)
    builder.add_node("classify", classify)
    builder.add_node("handle_refund", handle_refund)
    builder.add_node("handle_price", handle_price)
    builder.add_node("handle_other", handle_other)
    builder.add_edge(START, "classify")
    builder.add_conditional_edges(
        "classify",
        select_route,
        {"refund": "handle_refund", "price": "handle_price", "other": "handle_other"},
    )
    builder.add_edge("handle_refund", END)
    builder.add_edge("handle_price", END)
    builder.add_edge("handle_other", END)
    graph = builder.compile()

    for question in ("我想退货", "这个商品多少钱？", "怎么使用这个商品？"):
        result = graph.invoke({"question": question})
        print(f"{question} → {result['intent']} → {result['reply']}")

    # 模型返回未定义的意图时，Schema 校验会在走条件边前拦住它。
    try:
        RouteDecision.model_validate_json('{"intent": "warranty"}')
    except ValidationError:
        print("校验拒绝未知意图 warranty")
```

```text
我想退货 → refund → 请打开订单详情，选择‘申请退货’。
这个商品多少钱？ → price → 演示商品的标价是 99 元。
怎么使用这个商品？ → other → 请提供商品名称和问题详情。
校验拒绝未知意图 warranty
```

`RouteDecision` 用 Pydantic 检查分类结果，只有声明的意图才能写进 State。条件边的映射表再把意图转换成节点名。例如 `refund` 对应 `handle_refund`。接真实模型时，可以让模型按同一 Schema 输出结构化结果。若业务允许分类失败后转人工，可以在分类节点捕获校验错误并写入预先定义的兜底意图。 [工作流路由](https://docs.langchain.com/oss/python/langgraph/workflows-agents#routing)

### 动态派工

以写报告为例。输入给出的主题和栏目数每次都可能变化。编排节点先为栏目编号，再为每一节启动一个写作任务，最后按编号合并。

【主题与栏目】→【plan_report 生成章节计划】→【Send 动态启动 write_section】→【synthesize 合并报告】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-workflow-orchestrator-workers.png" alt="规划、动态写作和报告合并的 LangGraph 拓扑">
</p>

```python
from operator import add
from typing import Annotated, Literal, NotRequired, TypedDict

from langgraph.graph import END, START, StateGraph
from langgraph.types import Send


class Section(TypedDict):
    number: int
    title: str


class SectionDraft(TypedDict):
    number: int
    text: str


class WorkerInput(TypedDict):
    topic: str
    section: Section


class ReportState(TypedDict):
    topic: str
    requested_sections: list[str]
    plan: NotRequired[list[Section]]
    drafts: NotRequired[Annotated[list[SectionDraft], add]]
    report: NotRequired[str]


def plan_report(state: ReportState) -> dict[str, list[Section]]:
    # 每次运行根据输入生成计划。后续并行任务的数量由这份计划决定。
    plan = [
        Section(number=index, title=title)
        for index, title in enumerate(state["requested_sections"], start=1)
    ]
    return {"plan": plan}


def dispatch(state: ReportState) -> list[Send] | Literal["synthesize"]:
    # 空列表无法触发 worker，因此空计划用显式路由进入 synthesize。
    if not state["plan"]:
        return "synthesize"
    return [
        Send("write_section", {"topic": state["topic"], "section": section})
        for section in state["plan"]
    ]


def write_section(state: WorkerInput) -> dict[str, list[SectionDraft]]:
    # 每个 worker 只接收这一节所需的数据，输出经 reducer 追加到父图的 drafts。
    section = state["section"]
    text = f"{section['number']}. {section['title']}：介绍{state['topic']}的{section['title']}。"
    return {"drafts": [SectionDraft(number=section["number"], text=text)]}


def synthesize(state: ReportState) -> dict[str, str]:
    # 按计划中的序号排版，这样文档顺序独立于任务的完成顺序。
    drafts = sorted(state.get("drafts", []), key=lambda draft: draft["number"])
    if not drafts:
        return {"report": "没有需要撰写的章节。"}
    return {"report": "\n".join(draft["text"] for draft in drafts)}


if __name__ == "__main__":
    builder = StateGraph(ReportState)
    builder.add_node("plan_report", plan_report)
    builder.add_node("write_section", write_section, input_schema=WorkerInput)
    builder.add_node("synthesize", synthesize)
    builder.add_edge(START, "plan_report")
    builder.add_conditional_edges("plan_report", dispatch, ["write_section", "synthesize"])
    builder.add_edge("write_section", "synthesize")
    builder.add_edge("synthesize", END)
    graph = builder.compile()

    for sections in (["概念", "适用场景"], ["输入", "执行过程", "输出"], []):
        result = graph.invoke({"topic": "子图", "requested_sections": sections})
        print(f"计划 {len(result['plan'])} 节")
        print(result["report"])
```

```text
计划 2 节
1. 概念：介绍子图的概念。
2. 适用场景：介绍子图的适用场景。
计划 3 节
1. 输入：介绍子图的输入。
2. 执行过程：介绍子图的执行过程。
3. 输出：介绍子图的输出。
计划 0 节
没有需要撰写的章节。
```

| 运行中发生的事 | 对应实现 |
| --- | --- |
| 计划有几节，就启动几个工作任务 | 条件边为每一节返回一个 `Send("write_section", ...)`。 |
| 多个任务写同一个 `drafts` 字段 | 用 `add` reducer 合并每个任务返回的列表。 |
| 报告需要按原计划排序 | 工作任务随结果返回章节号，合并时按号排序。 |
| 计划为空 | 条件边直接走 `synthesize`，输出提示。 |

图中只画出一次 `write_section`，因为它表示一种节点。运行时同一个节点可以收到两份或三份不同的任务。 [编排器与工作节点](https://docs.langchain.com/oss/python/langgraph/workflows-agents#orchestrator-worker)

### 评估与改写

以编写运行指南为例。第一稿只有步骤，评估节点发现缺少注意事项就写入反馈。还有尝试次数时，根据反馈补写，再评估一遍。

【主题】→【generate 起草或改写】→【evaluate 检查】→【达标或耗尽时结束，其余回到 generate】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-workflow-evaluator-optimizer.png" alt="按评估反馈循环修改草稿的 LangGraph 拓扑">
</p>

```python
from typing import Literal, NotRequired, TypedDict

from langgraph.graph import END, START, StateGraph


class GuideState(TypedDict):
    topic: str
    max_attempts: int
    attempts: NotRequired[int]
    draft: NotRequired[str]
    feedback: NotRequired[str]
    accepted: NotRequired[bool]


def generate(state: GuideState) -> dict:
    attempts = state.get("attempts", 0) + 1
    draft = f"主题：{state['topic']}。先运行一个最小示例，再查看结果。"
    # 第一次先写草稿。之后收到评估节点的反馈，把它带入这一轮修改。
    if state.get("feedback") == "缺少注意事项":
        draft = f"{state['draft']} 注意事项：先确认依赖已安装。"
    return {"attempts": attempts, "draft": draft}


def evaluate(state: GuideState) -> dict:
    # 用明确的规则模拟评估模型。每次评估都产生判定和本轮反馈。
    accepted = "注意事项：" in state["draft"]
    return {"accepted": accepted, "feedback": "" if accepted else "缺少注意事项"}


def next_step(state: GuideState) -> Literal["generate", "finish"]:
    # 业务上限用来控制尝试次数。即使草稿没有达标，也会保留当前草稿和反馈。
    if state["accepted"] or state["attempts"] >= state["max_attempts"]:
        return "finish"
    return "generate"


if __name__ == "__main__":
    builder = StateGraph(GuideState)
    builder.add_node("generate", generate)
    builder.add_node("evaluate", evaluate)
    builder.add_edge(START, "generate")
    builder.add_edge("generate", "evaluate")
    builder.add_conditional_edges("evaluate", next_step, {"generate": "generate", "finish": END})
    graph = builder.compile()

    # 两种输入分别观察继续优化和机会耗尽。recursion_limit 额外限制图的超步数。
    for max_attempts in (2, 1):
        result = graph.invoke(
            {"topic": "运行 LangGraph", "max_attempts": max_attempts},
            {"recursion_limit": 10},
        )
        status = "通过" if result["accepted"] else "未达标"
        print(f"{status}，已尝试 {result['attempts']} 次")
        print(result["draft"])
        if result["feedback"]:
            print(f"评估反馈：{result['feedback']}")
```

```text
通过，已尝试 2 次
主题：运行 LangGraph。先运行一个最小示例，再查看结果。 注意事项：先确认依赖已安装。
未达标，已尝试 1 次
主题：运行 LangGraph。先运行一个最小示例，再查看结果。
评估反馈：缺少注意事项
```

业务上限 `max_attempts` 包括首次起草。两次机会时，第二稿补上注意事项后通过。只有一次机会时，流程结束并保留未达标的草稿与评估反馈，调用方可根据 `accepted` 决定如何展示。`recursion_limit` 另行限制图的超步数，给意外的长循环保留运行上限。 [评估器与优化器](https://docs.langchain.com/oss/python/langgraph/workflows-agents#evaluator-optimizer)

### RAG 检索问答

以配送问答为例。标准问法直接命中配送资料，口语问法先改写检索词再查一次。两次都找不到证据时，明确返回资料不足。

【用户问题】→【retrieve 找证据】→【引用证据回答 / rewrite 后重查 / 返回资料不足】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-workflow-rag.png" alt="检索、改写查询、引用证据或结束的 LangGraph 拓扑">
</p>

```python
from typing import Literal, NotRequired, TypedDict

from langgraph.graph import END, START, StateGraph


class Document(TypedDict):
    source_id: str
    excerpt: str
    terms: tuple[str, ...]


class SearchState(TypedDict):
    question: str
    query: NotRequired[str]
    attempts: NotRequired[int]
    evidence: NotRequired[list[Document]]
    answer: NotRequired[str]


DOCUMENTS: tuple[Document, ...] = (
    {"source_id": "shipping", "excerpt": "订单发货后一般 2 至 4 天送达。", "terms": ("配送", "多久")},
    {"source_id": "returns", "excerpt": "退货申请须在收货后 7 天内提交。", "terms": ("退货", "期限")},
)


def retrieve(state: SearchState) -> dict[str, list[Document] | int]:
    # 保留原问题，改写只影响下一次检索用的 query。
    query = state.get("query", state["question"])
    # 命中两项关键词才作为证据。本地规则用来替代真实检索后的相关性评估。
    evidence = [doc for doc in DOCUMENTS if sum(term in query for term in doc["terms"]) >= 2]
    return {"evidence": evidence, "attempts": state.get("attempts", 0) + 1}


def choose_route(state: SearchState) -> Literal["answer", "rewrite", "no_evidence"]:
    if state["evidence"]:
        return "answer"
    return "rewrite" if state["attempts"] < 2 else "no_evidence"


def rewrite(state: SearchState) -> dict[str, str]:
    # 用规则模拟查询改写。第二次检索后仍未命中就会结束，避免一直循环。
    query = (
        state["question"].replace("包裹", "配送").replace("几天到", "多久").replace("保修", "质保")
    )
    return {"query": query}


def cite_evidence(state: SearchState) -> dict[str, str]:
    # 示例直接摘录证据，接入模型时可把同一批文档作为生成上下文，并返回来源 ID。
    excerpts = [f"{doc['excerpt']} [{doc['source_id']}]" for doc in state["evidence"]]
    return {"answer": "\n".join(excerpts)}


def no_evidence(_state: SearchState) -> dict[str, str]:
    return {"answer": "现有资料不足以回答这个问题。"}


if __name__ == "__main__":
    builder = StateGraph(SearchState)
    builder.add_node("retrieve", retrieve)
    builder.add_node("rewrite", rewrite)
    builder.add_node("answer", cite_evidence)
    builder.add_node("no_evidence", no_evidence)
    builder.add_edge(START, "retrieve")
    builder.add_conditional_edges("retrieve", choose_route)
    builder.add_edge("rewrite", "retrieve")
    builder.add_edge("answer", END)
    builder.add_edge("no_evidence", END)
    graph = builder.compile()

    for question in ("配送需要多久？", "包裹几天到？", "商品保修吗？"):
        result = graph.invoke({"question": question})
        print(f"{question} 检索 {result['attempts']} 次 → {result['answer']}")
        if "query" in result:
            print(f"  改写后的检索词 {result['query']}")
```

```text
配送需要多久？ 检索 1 次 → 订单发货后一般 2 至 4 天送达。 [shipping]
包裹几天到？ 检索 2 次 → 订单发货后一般 2 至 4 天送达。 [shipping]
  改写后的检索词 配送多久？
商品保修吗？ 检索 2 次 → 现有资料不足以回答这个问题。
  改写后的检索词 商品质保吗？
```

| 输入 | 执行结果 |
| --- | --- |
| 「配送需要多久？」 | 第一次就找到配送资料，回答附带来源 `[shipping]`。 |
| 「包裹几天到？」 | `rewrite` 只更新 `query`。第二次用改写后的词查到同一来源，原 `question` 仍保留。 |
| 「商品保修吗？」 | 两次都找不到支持回答的片段，走 `no_evidence`。 |

示例用关键词表示相关性，用摘录代替生成。接入正式资料时，可以把 `retrieve` 换成真实检索，将相关性判断接到条件边，再让回答节点基于通过检查的片段生成回复。来源 ID 可以随片段保留，供回答引用。 [LangGraph RAG 示例](https://docs.langchain.com/oss/python/langgraph/agentic-rag)

### 会话交接

以客服退货为例。咨询助手收到「我要退货」时，通过工具把当前会话交给退货助手。用户第二轮只说「商品尺寸不合适」，系统仍知道这句话是退货原因。

【咨询入口】→【intake 请求交接工具】→【tools 写入接手人并跳到 returns】→【同线程下一轮直接进入 returns】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-workflow-agent-handoff.png" alt="咨询助手调用交接工具切换到退货助手的 LangGraph 拓扑">
</p>

```python
from typing import Literal, NotRequired

from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from langchain_core.runnables import RunnableConfig
from langchain_core.tools import tool
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode, ToolRuntime, tools_condition
from langgraph.types import Command


class SupportState(MessagesState):
    active_agent: NotRequired[Literal["intake", "returns"]]


def route_turn(state: SupportState) -> Literal["intake", "returns"]:
    # 每次收到新用户消息都从 START 执行。通过检查点中的 active_agent 找到当前处理人。
    return state.get("active_agent", "intake")


def intake(state: SupportState) -> dict[str, list[AIMessage]]:
    if "退货" in state["messages"][-1].text:
        # 用规则模拟模型主动选择交接工具。这里先写 AIMessage，工具节点再执行交接。
        call = {
            "name": "transfer_to_returns",
            "args": {},
            "id": f"transfer-{len(state['messages'])}",
        }
        reply = AIMessage(name="intake", content="", tool_calls=[call])
    else:
        reply = AIMessage(name="intake", content="我可以帮你咨询商品或转接退货助手。")
    return {"messages": [reply]}


@tool
def transfer_to_returns(runtime: ToolRuntime[None, SupportState]) -> Command:
    """把当前会话交给退货助手。"""
    call_id = runtime.tool_call_id
    assert call_id is not None
    # 补上匹配工具调用 ID 的响应，让消息历史保留完整的调用与结果。
    reply = ToolMessage(content="已交给退货助手", tool_call_id=call_id)
    # update 保存下一轮的处理人，goto 让接手的助手在当前轮立即运行。
    return Command(update={"active_agent": "returns", "messages": [reply]}, goto="returns")


def returns(state: SupportState) -> dict[str, list[AIMessage]]:
    # 退货助手读取交接前后的用户消息。名字标记用于显示每条消息的作者。
    current = state["messages"][-1]
    if isinstance(current, ToolMessage):
        reply = "我来处理退货，请说一下原因。"
    else:
        reply = f"已收到退货原因『{current.text}』，请在订单详情页提交申请。"
    return {"messages": [AIMessage(name="returns", content=reply)]}


if __name__ == "__main__":
    builder = StateGraph(SupportState)
    builder.add_node("intake", intake)
    builder.add_node("tools", ToolNode([transfer_to_returns]), destinations=("returns",))
    builder.add_node("returns", returns)
    builder.add_conditional_edges(START, route_turn)
    builder.add_conditional_edges("intake", tools_condition, {"tools": "tools", END: END})
    builder.add_edge("returns", END)
    graph = builder.compile(checkpointer=InMemorySaver())

    for thread_id, question in (
        ("support-A", "我要退货"),
        ("support-A", "商品尺寸不合适"),
        ("support-B", "你能做什么？"),
    ):
        config: RunnableConfig = {"configurable": {"thread_id": thread_id}}
        print(f"{thread_id} 用户：{question}")
        # 节点增量能直接验证第二轮跳过了 intake。
        for part in graph.stream(
            {"messages": [HumanMessage(content=question)]},
            config=config,
            stream_mode="updates",
            version="v2",
        ):
            for node, update in part["data"].items():
                print(f"  执行节点 {node}")
                for message in (update or {}).get("messages", []):
                    if isinstance(message, AIMessage) and message.tool_calls:
                        call = message.tool_calls[0]
                        print(f"  请求交接工具 {call['id']}")
                    elif isinstance(message, ToolMessage):
                        print(f"  工具响应 {message.tool_call_id}：{message.text}")
                    else:
                        print(f"  {message.name}：{message.text}")
```

```text
support-A 用户：我要退货
  执行节点 intake
  请求交接工具 transfer-1
  执行节点 tools
  工具响应 transfer-1：已交给退货助手
  执行节点 returns
  returns：我来处理退货，请说一下原因。
support-A 用户：商品尺寸不合适
  执行节点 returns
  returns：已收到退货原因『商品尺寸不合适』，请在订单详情页提交申请。
support-B 用户：你能做什么？
  执行节点 intake
  intake：我可以帮你咨询商品或转接退货助手。
```

| 哪一轮 | 由什么决定下一步 |
| --- | --- |
| 本轮交接后 | `Command(goto="returns")` 让退货助手马上询问原因，`ToolMessage` 用原来的调用 ID 配对交接回执。 |
| `support-A` 下一轮 | `Command.update` 保存的 `active_agent="returns"` 随检查点保留。新消息从 `START` 进入，条件入口据此选中 `returns`。 |
| `support-B` 第一次输入 | 新线程没有接手人记录，条件入口默认选择 `intake`。 |

这个案例把咨询和退货助手用本地规则模拟出来，日志可以直接看出跨轮选路和工具回执是怎样协同的。 [LangChain 多助手交接](https://docs.langchain.com/oss/python/langchain/multi-agent/handoffs)

## 十、上线准备

### 上下文管理

以库存助手的多轮对话为例。历史里有 8 条消息，其中包含一组工具请求和结果。本轮给模型的输入预算是 6 条，运行后再从当前状态移除最早的一问一答，观察旧快照还有多少条。

【历史消息】→【prepare_context 裁剪本轮模型输入】→【按 ID 更新当前状态】→【对照新旧快照】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-production-context-window.png" alt="准备模型上下文的 LangGraph 拓扑">
</p>

| 操作 | 影响范围 | 示例结果 |
| --- | --- | --- |
| `trim_messages(...)` | 从已有消息挑选本轮要送入模型的输入。 | 本轮选中 6 条，当前 State 仍有 8 条。 |
| `RemoveMessage(id=...)` | 交给 `MessagesState` 的 reducer，按 ID 从当前状态移除消息。 | 新快照剩 6 条。 |
| 读取删除前的 `snapshot.config` | 按检查点 ID 去读取删除前的历史快照。 | 旧快照仍有 8 条。 |

```python
from typing import NotRequired, TypedDict

from langchain_core.messages import (
    AIMessage,
    HumanMessage,
    RemoveMessage,
    SystemMessage,
    ToolMessage,
    trim_messages,
)
from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, MessagesState, StateGraph


class ConversationState(MessagesState):
    prompt_message_ids: NotRequired[list[str | None]]


class ContextUpdate(TypedDict):
    prompt_message_ids: list[str | None]


def prepare_context(state: ConversationState) -> ContextUpdate:
    # 按尾部优先裁剪，保留开头的系统消息。正文从 human 开始，避免截断后以孤立的工具结果开头。
    prompt_messages = trim_messages(
        state["messages"],
        max_tokens=6,
        token_counter=len,
        strategy="last",
        include_system=True,
        start_on="human",
    )
    # 接入模型时在此调用 model.invoke(prompt_messages)。示例只记录入模的消息 ID。
    # 这里只写入选中的 ID。裁剪后的列表用作模型输入，State 继续保留原有消息。
    return {"prompt_message_ids": [message.id for message in prompt_messages]}


if __name__ == "__main__":
    builder = StateGraph(ConversationState)
    builder.add_node("prepare_context", prepare_context)
    builder.add_edge(START, "prepare_context")
    builder.add_edge("prepare_context", END)
    graph = builder.compile(checkpointer=InMemorySaver())
    config: RunnableConfig = {"configurable": {"thread_id": "context-window"}}

    conversation = [
        SystemMessage(content="你是库存助手。", id="system"),
        HumanMessage(content="你好。", id="old-user"),
        AIMessage(content="你好，有什么可以帮你？", id="old-reply"),
        HumanMessage(content="苹果有几件？", id="stock-user"),
        AIMessage(
            content="",
            id="tool-request",
            tool_calls=[{"name": "check_stock", "args": {"sku": "APPLE"}, "id": "stock-call"}],
        ),
        ToolMessage(content="6", tool_call_id="stock-call", id="tool-result"),
        AIMessage(content="苹果有 6 件。", id="stock-reply"),
        HumanMessage(content="可以预留两件吗？", id="current-user"),
    ]
    result = graph.invoke({"messages": conversation}, config=config)
    print("模型输入", result["prompt_message_ids"])
    print("当前状态消息数", len(result["messages"]))
    before = graph.get_state(config)

    # add_messages 识别 RemoveMessage，根据 ID 从当前状态删除。此处一次删除完整的一轮。
    # update_state 会创建新检查点，更早的快照仍可能包含这些历史消息。
    graph.update_state(
        config, {"messages": [RemoveMessage(id="old-user"), RemoveMessage(id="old-reply")]}
    )
    print("删除后消息数", len(graph.get_state(config).values["messages"]))
    print("删除前快照的消息数", len(graph.get_state(before.config).values["messages"]))
```

```text
模型输入 ['system', 'stock-user', 'tool-request', 'tool-result', 'stock-reply', 'current-user']
当前状态消息数 8
删除后消息数 6
删除前快照的消息数 8
```

`token_counter=len` 按消息条数模拟预算，接入实际模型时应按 token 预算裁剪。这个例子保留了系统消息和后续完整的库存工具请求与结果。裁剪包含工具调用的历史时，要保留匹配的请求和响应。需要从存储中移除原文时，保存原文的旧检查点和应用自己的消息表也在删除范围内。 [LangGraph 对话历史管理](https://docs.langchain.com/oss/python/langgraph/add-memory)

### 幂等写入

以订单预留 2 件库存为例。库存服务已经扣减成功，连接却在返回预留单号前断开。图恢复后用同一个业务操作键再请求一次，库存服务可以返回第一次的预留单号。

【订单与数量】→【reserve_stock 调用库存服务】→【写入后失去响应】→【用原操作键恢复并取回预留单】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-production-idempotent-reservation.png" alt="预留库存的 LangGraph 拓扑">
</p>

```python
from threading import Lock
from typing import NotRequired, TypedDict

from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph


class ReservationState(TypedDict):
    order_id: str
    quantity: int
    reservation_id: NotRequired[str]


class InventoryService:
    def __init__(self) -> None:
        self.stock = 10
        self.calls = 0
        self.reservations: dict[str, tuple[int, str]] = {}
        self.lock = Lock()

    def reserve(self, *, key: str, quantity: int) -> str:
        with self.lock:
            self.calls += 1
            previous = self.reservations.get(key)
            if previous is not None:
                saved_quantity, reservation_id = previous
                if saved_quantity != quantity:
                    raise ValueError("同一个幂等键收到不同的预留数量")
                return reservation_id

            if not 0 < quantity <= self.stock:
                raise ValueError("预留数量无效或库存不足")
            reservation_id = f"R-{len(self.reservations) + 1:03d}"
            # 模拟服务端在同一个事务里扣库存和保存幂等记录。锁只提供本进程内的原子性。
            self.stock -= quantity
            self.reservations[key] = (quantity, reservation_id)
            raise ConnectionError("模拟服务已写入，但客户端未收到响应")


if __name__ == "__main__":
    service = InventoryService()

    def reserve_stock(state: ReservationState) -> dict[str, str]:
        # 业务订单号在重试时保持不变。每次都生成 UUID 会把同一笔预留当成新请求。
        key = f"order:{state['order_id']}:reserve-stock"
        return {"reservation_id": service.reserve(key=key, quantity=state["quantity"])}

    builder = StateGraph(ReservationState)
    builder.add_node("reserve_stock", reserve_stock)
    builder.add_edge(START, "reserve_stock")
    builder.add_edge("reserve_stock", END)
    graph = builder.compile(checkpointer=InMemorySaver())
    config: RunnableConfig = {"configurable": {"thread_id": "order-42"}}

    try:
        graph.invoke({"order_id": "42", "quantity": 2}, config, durability="sync")
    except ConnectionError as error:
        print("首次运行失败", error)

    snapshot = graph.get_state(config)
    # 图没有拿到节点输出，所以检查点仍然等待 reserve_stock，服务端库存已变更。
    print("待执行节点", snapshot.next, "图内预留单号", snapshot.values.get("reservation_id"))
    print("首次请求后的库存", service.stock)
    result = graph.invoke(None, config, durability="sync")
    print("恢复后预留单号", result["reservation_id"])
    print(
        "服务调用次数", service.calls,
        "预留单数", len(service.reservations),
        "剩余库存", service.stock,
    )
```

```text
首次运行失败 模拟服务已写入，但客户端未收到响应
待执行节点 ('reserve_stock',) 图内预留单号 None
首次请求后的库存 8
恢复后预留单号 R-001
服务调用次数 2 预留单数 1 剩余库存 8
```

| 第一次请求后 | 恢复后 |
| --- | --- |
| 图的快照还等着 `reserve_stock`，没有预留单号。 | 图拿到服务端原先生成的 `R-001`。 |
| 库存已经从 10 减到 8。 | 服务总共收到两次调用，仍只有一张预留单，库存保持 8。 |

示例把订单号和操作类型拼成幂等键。同一个键对应不同数量时，服务拒绝这次请求。生产中的库存服务可以用数据库唯一键和事务，把扣库存和幂等记录放在同一次提交中。`durability="sync"` 控制图检查点何时写入，库存服务用自己的幂等记录处理重复请求。 [重试边界与幂等](https://docs.langchain.com/oss/python/langgraph/fault-tolerance#retry-boundaries-and-idempotency)

### 检查点兼容

以待审批的工单为例。旧版有一张工单停在 `review`，新版加了 `prepare_v2` 来配置通知渠道。两版使用同一个 Checkpointer，分别用新版处理暂停的旧工单与刚创建的新工单。

【旧工单从 review 恢复 / 新工单从 prepare_v2 进入】→【review 按业务版本处理】→【旧版记日志 / 新版发站内信】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-production-checkpoint-v1.png" alt="旧版工单直接进入 review 的 LangGraph 拓扑" style="max-width: 46%; vertical-align: top;">
  <img src="/img/ai/langgraph-production-checkpoint-v2.png" alt="新版工单先进入 prepare_v2 再审批的 LangGraph 拓扑" style="max-width: 46%; vertical-align: top;">
</p>

```python
from typing import NotRequired, TypedDict

from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph
from langgraph.types import Command, interrupt


class ReviewV1(TypedDict):
    ticket: str
    result: NotRequired[str]


class ReviewV2(ReviewV1):
    # 旧检查点没有这两个字段。用可选字段并给出默认值，可以继续读取已有数据。
    workflow_version: NotRequired[int]
    notification_channel: NotRequired[str]


def review_v1(state: ReviewV1) -> dict[str, str]:
    approved = interrupt({"ticket": state["ticket"], "question": "批准这张工单吗？"})
    status = "已批准" if approved is True else "已拒绝"
    return {"result": f"{state['ticket']} {status}，写入处理日志"}


def prepare_v2(_state: ReviewV2) -> dict[str, int | str]:
    # 只有走新版入口的线程会进入这个节点。已经暂停的旧线程会从 review 恢复。
    return {"workflow_version": 2, "notification_channel": "站内信"}


def review_v2(state: ReviewV2) -> dict[str, str]:
    # 保留旧节点的 interrupt 调用顺序和审批载荷，旧客户端仍可以提交布尔审批结果。
    approved = interrupt({"ticket": state["ticket"], "question": "批准这张工单吗？"})
    status = "已批准" if approved is True else "已拒绝"
    if state.get("workflow_version", 1) == 1:
        return {"result": f"{state['ticket']} {status}，写入处理日志"}
    return {"result": f"{state['ticket']} {status}，发送{state['notification_channel']}"}


if __name__ == "__main__":
    saver = InMemorySaver()
    old_builder = StateGraph(ReviewV1)
    old_builder.add_node("review", review_v1)
    old_builder.add_edge(START, "review")
    old_builder.add_edge("review", END)
    old_graph = old_builder.compile(checkpointer=saver)

    existing: RunnableConfig = {"configurable": {"thread_id": "existing-ticket"}}
    old_graph.invoke({"ticket": "T-01"}, existing)
    print("旧版暂停节点", old_graph.get_state(existing).next)

    new_builder = StateGraph(ReviewV2)
    new_builder.add_node("prepare_v2", prepare_v2)
    # review 是已写入旧检查点的节点名，升级时要保留它作为恢复入口。
    new_builder.add_node("review", review_v2)
    new_builder.add_edge(START, "prepare_v2")
    new_builder.add_edge("prepare_v2", "review")
    new_builder.add_edge("review", END)
    new_graph = new_builder.compile(checkpointer=saver)

    print("旧线程恢复", new_graph.invoke(Command(resume=True), existing)["result"])
    fresh: RunnableConfig = {"configurable": {"thread_id": "new-ticket"}}
    new_graph.invoke({"ticket": "T-02"}, fresh)
    print("新线程版本", new_graph.get_state(fresh).values["workflow_version"])
    print("新线程恢复", new_graph.invoke(Command(resume=True), fresh)["result"])
```

```text
旧版暂停节点 ('review',)
旧线程恢复 T-01 已批准，写入处理日志
新线程版本 2
新线程恢复 T-02 已批准，发送站内信
```

| 升级时要兼容的内容 | 这个例子怎么处理 |
| --- | --- |
| 旧检查点里的待执行节点名 | 新图继续将审批节点注册为 `review`。 |
| 旧记录缺少新版 State 字段 | 新字段用 `NotRequired`。旧工单缺少 `workflow_version` 时，默认按版本 1 处理。 |
| 旧客户端提交的中断答案 | 审批仍使用原问题结构和布尔回复。节点内有多个中断时，也要保持调用顺序可重放。 |
| 两个版本的业务差异 | 新线程从 `prepare_v2` 开始，保存版本号 2 和通知渠道。旧线程使用旧业务规则。 |

测试升级时，先用旧图生成一条确实处于暂停状态的线程，再切换到新版并恢复这条线程。本例用进程内的 `InMemorySaver` 模拟共享后端，跨进程发布时要让两版读取同一套持久化数据。 [LangGraph 向后兼容](https://docs.langchain.com/oss/python/langgraph/backward-compatibility)

### 图测试

以订单审批为例。金额低于 100 元可以直接提交，达到 100 元要审批，非法输入必须在进入业务流程前验证。示例把提交函数注入图，用 `Mock` 记录实际调用次数和参数。

【订单请求】→【validate_order 校验金额】→【小额直接提交 / 大额进入 review】→【按审批结果提交或拒绝】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-production-order-testing.png" alt="校验订单、按金额进入审批或提交的 LangGraph 拓扑">
</p>

```python
import unittest
from collections.abc import Callable
from typing import Annotated, Literal, NotRequired, TypedDict
from unittest.mock import Mock

from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph
from langgraph.types import Command, interrupt
from pydantic import BaseModel, Field, ValidationError


class OrderRequest(BaseModel):
    # 金额单位为元。严格模式拒绝字符串和布尔值，gt=0 拒绝零和负数。
    amount: Annotated[int, Field(strict=True, gt=0)]


class OrderState(TypedDict):
    amount: int
    status: NotRequired[str]


def validate_order(state: OrderRequest) -> dict[str, int]:
    # LangGraph 根据节点参数类型构造 OrderRequest，成功后才进入函数和下游路由。
    return {"amount": state.amount}


def classify(state: OrderState) -> Literal["review", "submit"]:
    return "review" if state["amount"] >= 100 else "submit"


def review(state: OrderState) -> Command[Literal["submit", "__end__"]]:
    approved = interrupt({"amount": state["amount"]})
    if approved is True:
        return Command(goto="submit")
    return Command(update={"status": "rejected"}, goto=END)


def build_graph(submit_order: Callable[[int], str]):
    def submit(state: OrderState) -> dict[str, str]:
        return {"status": submit_order(state["amount"])}

    builder = StateGraph(OrderState)
    builder.add_node("validate_order", validate_order)
    builder.add_node("review", review)
    builder.add_node("submit", submit)
    builder.add_edge(START, "validate_order")
    builder.add_conditional_edges("validate_order", classify)
    builder.add_edge("submit", END)
    return builder.compile(checkpointer=InMemorySaver())


class OrderGraphTests(unittest.TestCase):
    def test_invalid_request(self) -> None:
        invalid_payloads: tuple[dict[str, object], ...] = (
            {"amount": "99"}, {"amount": True}, {"amount": 0}, {},
        )
        for payload in invalid_payloads:
            with self.subTest(payload=payload):
                submit_order = Mock(return_value="submitted")
                graph = build_graph(submit_order)
                config: RunnableConfig = {"configurable": {"thread_id": "invalid"}}

                with self.assertRaises(ValidationError):
                    graph.invoke(payload, config, version="v2")
                submit_order.assert_not_called()

    def test_threshold(self) -> None:
        # 直接调用路由函数，单独验证阈值，失败时可定位到业务规则。
        self.assertEqual(classify({"amount": 99}), "submit")
        self.assertEqual(classify({"amount": 100}), "review")

    def test_auto_submit(self) -> None:
        submit_order = Mock(return_value="submitted")
        graph = build_graph(submit_order)
        config: RunnableConfig = {"configurable": {"thread_id": "auto"}}
        result = graph.invoke({"amount": 99}, config, version="v2")
        self.assertEqual(result.value["status"], "submitted")
        submit_order.assert_called_once_with(99)

    def test_approval_routes(self) -> None:
        for approved, expected in ((True, "submitted"), (False, "rejected")):
            with self.subTest(approved=approved):
                submit_order = Mock(return_value="submitted")
                graph = build_graph(submit_order)
                config: RunnableConfig = {"configurable": {"thread_id": "manual"}}

                # 从公开入口运行整张图，并断言暂停位置与中断数据。
                paused = graph.invoke({"amount": 150}, config, version="v2")
                self.assertEqual(graph.get_state(config).next, ("review",))
                self.assertEqual(len(paused.interrupts), 1)
                self.assertEqual(paused.interrupts[0].value, {"amount": 150})
                submit_order.assert_not_called()

                result = graph.invoke(Command(resume=approved), config, version="v2")
                self.assertEqual(result.value["status"], expected)
                self.assertEqual(graph.get_state(config).next, ())
                if approved:
                    submit_order.assert_called_once_with(150)
                else:
                    submit_order.assert_not_called()


if __name__ == "__main__":
    unittest.main(verbosity=2)
```

```text
test_approval_routes (__main__.OrderGraphTests.test_approval_routes) ... ok
test_auto_submit (__main__.OrderGraphTests.test_auto_submit) ... ok
test_invalid_request (__main__.OrderGraphTests.test_invalid_request) ... ok
test_threshold (__main__.OrderGraphTests.test_threshold) ... ok

----------------------------------------------------------------------
Ran 4 tests in 0.012s

OK
```

| 测试项 | 断言 |
| --- | --- |
| 路由阈值 | 99 元走 `submit`，100 元走 `review`。 |
| 小额订单 | 调用提交接口一次，参数是 99。 |
| 审批 | 暂停时 `next` 指向 `review`，提交接口尚未调用。批准后提交一次，拒绝后调用次数仍为零。 |
| 非法金额 | 金额为字符串、布尔值、零或字段缺失时抛出校验异常，提交接口调用次数为零。 |

阈值可以直接调用路由函数测试。中断和副作用用图的公开入口测试，每条路径使用独立的图实例和 Checkpointer。 [LangGraph 测试](https://docs.langchain.com/oss/python/langgraph/test)

### 本地追踪

以清理订单号为例。正常请求经过清理和校验后结束，空订单号在 `validate` 失败。给请求附上 `request_id`，用本地回调观察错误从哪个节点抛出，并记录节点和整张图的耗时。

【订单号与请求 ID】→【normalize 清理格式】→【validate 校验】→【记录成功或失败的调用轨迹】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-production-local-tracing.png" alt="清理和校验订单号的 LangGraph 拓扑">
</p>

```python
from time import perf_counter
from typing import Any, NotRequired, TypedDict
from uuid import UUID

from langchain_core.callbacks import BaseCallbackHandler
from langchain_core.runnables import RunnableConfig
from langgraph.graph import END, START, StateGraph


class LocalTrace(BaseCallbackHandler):
    def __init__(self) -> None:
        self.active: dict[UUID, tuple[str, float]] = {}

    def on_chain_start(
        self,
        serialized: dict[str, Any] | None,
        inputs: Any,
        *,
        run_id: UUID,
        parent_run_id: UUID | None = None,
        tags: list[str] | None = None,
        metadata: dict[str, Any] | None = None,
        **kwargs: Any,
    ) -> None:
        # 同一张图还会发出框架内部事件。这里只记录图及指定的业务节点。
        name = kwargs.get("name")
        if name not in ("format_order", "normalize", "validate"):
            return
        self.active[run_id] = (name, perf_counter())
        parent = self.active.get(parent_run_id) if parent_run_id is not None else None
        parent_name = parent[0] if parent else "根调用"
        request_id = (metadata or {}).get("request_id")
        print(f"开始 {name}，父调用 {parent_name}，请求 {request_id}，标签 {tags}")

    def on_chain_end(self, outputs: Any, *, run_id: UUID, **kwargs: Any) -> None:
        self.finish(run_id, "成功")

    def on_chain_error(self, error: BaseException, *, run_id: UUID, **kwargs: Any) -> None:
        self.finish(run_id, f"失败 {type(error).__name__}")

    def finish(self, run_id: UUID, status: str) -> None:
        # 用 run_id 将开始和结束事件配对。示例只打印标签和状态，省略请求正文及节点结果。
        span = self.active.pop(run_id, None)
        if span is None:
            return
        name, started = span
        print(f"结束 {name}，{status}，{(perf_counter() - started) * 1000:.2f} ms")


class OrderState(TypedDict):
    reference: str
    normalized: NotRequired[str]


def normalize(state: OrderState) -> dict[str, str]:
    return {"normalized": state["reference"].strip().upper()}


def validate(state: OrderState) -> dict[str, str]:
    if not state["normalized"]:
        raise ValueError("订单号不能为空")
    return {}


if __name__ == "__main__":
    builder = StateGraph(OrderState)
    builder.add_node("normalize", normalize)
    builder.add_node("validate", validate)
    builder.add_edge(START, "normalize")
    builder.add_edge("normalize", "validate")
    builder.add_edge("validate", END)
    graph = builder.compile()

    for request_id, reference in (("req-001", " order-42 "), ("req-002", " ")):
        # RunnableConfig 的 tags 和 metadata 会传给子调用。run_name 命名这次根调用。
        config: RunnableConfig = {
            "callbacks": [LocalTrace()],
            "run_name": "format_order",
            "tags": ["chapter-06"],
            "metadata": {"request_id": request_id},
        }
        try:
            graph.invoke({"reference": reference}, config)
        except ValueError:
            print("调用方收到校验异常")
```

```text
开始 format_order，父调用 根调用，请求 req-001，标签 ['chapter-06']
开始 normalize，父调用 format_order，请求 req-001，标签 ['graph:step:1', 'chapter-06']
结束 normalize，成功，0.02 ms
开始 validate，父调用 format_order，请求 req-001，标签 ['graph:step:2', 'chapter-06']
结束 validate，成功，0.02 ms
结束 format_order，成功，0.36 ms
开始 format_order，父调用 根调用，请求 req-002，标签 ['chapter-06']
开始 normalize，父调用 format_order，请求 req-002，标签 ['graph:step:1', 'chapter-06']
结束 normalize，成功，0.02 ms
开始 validate，父调用 format_order，请求 req-002，标签 ['graph:step:2', 'chapter-06']
结束 validate，失败 ValueError，0.01 ms
结束 format_order，失败 ValueError，0.29 ms
调用方收到校验异常
```

`request_id` 关联同一业务请求内的日志，`run_id` 用来配对一次调用的开始和结束，`parent_run_id` 让节点日志可以找到所属的图调用。示例只打印标签、状态和耗时，便于在本地看到 `req-002` 先在 `validate` 失败，再把异常传给调用方。耗时会因运行环境而变。 [LangGraph 流式诊断](https://docs.langchain.com/oss/python/langgraph/streaming)

### 本地部署

以把审核和配送查询提供给前端为例。Agent Server 通过 `langgraph.json` 加载两个图。SDK 创建线程、提交输入，收到问题后用原线程提交答案。

【SDK 创建线程】→【运行 review 或 chat】→【服务返回中断问题】→【同线程提交 resume】→【读取最终结果】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-production-server-review.png" alt="本地 Agent Server 审核图的 LangGraph 拓扑" style="max-width: 46%; vertical-align: top;">
  <img src="/img/ai/langgraph-production-server-chat.png" alt="本地 Agent Server 配送查询图的 LangGraph 拓扑" style="max-width: 46%; vertical-align: top;">
</p>

项目的 `04_interrupt_tools_deploy/deployment` 目录已提供两个图文件和配置。

```json
{
  "dependencies": ["langgraph==1.2.24", "langchain-core==1.8.5"],
  "graphs": {
    "review": "./review_graph.py:graph",
    "chat": "./chat_graph.py:graph"
  },
  "env": ".env"
}
```

从项目根目录启动本地开发服务。示例使用固定业务数据，`.env.example` 关闭了 LangSmith 追踪。

```bash
cd 04_interrupt_tools_deploy/deployment
cp -n .env.example .env
conda run -n langgraph --no-capture-output langgraph dev --no-browser
```

另开终端回到项目根目录运行 SDK 脚本。下面是 `call_local_server.py` 的核心调用逻辑。

```bash
conda run -n langgraph python 04_interrupt_tools_deploy/deployment/call_local_server.py
```

```python
from typing import Any

from langgraph_sdk import get_sync_client


SERVER_URL = "http://127.0.0.1:2024"


def pending_interrupt(result: dict[str, Any] | list[dict]) -> dict[str, Any]:
    # runs.wait() 返回 JSON。中断的值由服务通过 __interrupt__ 字段返回。
    if not isinstance(result, dict) or not result.get("__interrupt__"):
        raise RuntimeError("这次运行没有返回预期的中断")
    return result["__interrupt__"][0]["value"]


if __name__ == "__main__":
    client = get_sync_client(url=SERVER_URL, api_key=None)

    # review 和 chat 是 langgraph.json 的图 ID。创建线程后用同一 ID 恢复运行。
    thread_id = client.threads.create()["thread_id"]
    result = client.runs.wait(thread_id, "review", input={"topic": "LangGraph"})
    for answer in ("中断学习记录", "补充两个示例", True):
        print("服务端提问", pending_interrupt(result)["question"])
        # SDK 的 command 是 JSON 字典，对应本地 Python API 的 Command(resume=...)。
        result = client.runs.wait(thread_id, "review", command={"resume": answer})
    print("审核图结果", result["summary"])

    decisions = (
        {"type": "approve"},
        {"type": "edit", "edited_action": {"name": "delivery_estimate", "args": {"city": "上海"}}},
        {"type": "reject", "message": "本次先跳过查询"},
    )
    for decision in decisions:
        thread_id = client.threads.create()["thread_id"]
        result = client.runs.wait(
            thread_id, "chat", input={"messages": [{"role": "user", "content": "查配送 北京"}]}
        )
        request = pending_interrupt(result)["action_requests"][0]
        print("服务端待审核", request["name"], request["args"])
        result = client.runs.wait(thread_id, "chat", command={"resume": {"decisions": [decision]}})
        print(decision["type"], "→", result["messages"][-1]["content"])
```

```text
服务端提问 请输入标题
服务端提问 请输入备注
服务端提问 是否批准预览
审核图结果 已批准《中断学习记录》／补充两个示例
服务端待审核 delivery_estimate {'city': '北京'}
approve → 北京预计 2 天送达
服务端待审核 delivery_estimate {'city': '北京'}
edit → 上海预计 1 天送达
服务端待审核 delivery_estimate {'city': '北京'}
reject → 本次先跳过查询
```

| 调用阶段 | SDK 怎么传 |
| --- | --- |
| 开始运行 | 创建线程，把线程 ID、图 ID 和 `input` 交给 `client.runs.wait(...)`。 |
| 读取待答问题 | 从返回 JSON 的 `__interrupt__` 读取载荷。 |
| 恢复运行 | 沿用线程 ID 和图 ID，传 `command={"resume": 答案}`。 |
| 读取结果 | 审核图读 `summary`，聊天图读最后一条 `messages` 的内容。 |

`langgraph dev` 是本地开发入口，可以用这个流程先验证客户端能处理暂停和继续。部署到生产环境时还需要使用持久化后端，并在服务端校验调用方是否有权读取或恢复该线程。 [LangGraph 本地服务](https://docs.langchain.com/oss/python/langgraph/local-server)

### 同线程请求

以同一订单页连续提交两条请求为例。第一条还在运行时，Agent Server 可以拒绝后来的运行，也可以让它排队。这个选择通过创建运行的 `multitask_strategy` 指定。

【同一 thread_id】→【运行第一条请求】→【第二条按策略拒绝或排队】

<p style="text-align: center;">
  <img src="/img/ai/langgraph-server-queue-demo.png" alt="供 Agent Server 测试同线程并发的 LangGraph 拓扑">
</p>

把下面的短图保存为部署目录里的 `queue_demo.py`，在现有 `langgraph.json` 的 `graphs` 中加上 `"queue_demo": "./queue_demo.py:graph"`，再启动本地服务。节点中的等待只用于稳定复现两个请求重叠。

```python
from operator import add
from time import sleep
from typing import Annotated, TypedDict

from langgraph.graph import END, START, StateGraph


class QueueState(TypedDict):
    label: str
    handled: Annotated[list[str], add]


def handle(state: QueueState) -> dict[str, list[str]]:
    # 放慢本地演示，让客户端有时间在第一条运行结束前提交第二条。
    sleep(2)
    return {"handled": [state["label"]]}


builder = StateGraph(QueueState)
builder.add_node("handle", handle)
builder.add_edge(START, "handle")
builder.add_edge("handle", END)
graph = builder.compile()
```

客户端等第一条运行进入 `running`，再分别演示拒绝和排队。

```python
from time import monotonic, sleep

from httpx import HTTPStatusError
from langgraph_sdk import get_sync_client


def wait_running(client, thread_id: str, run_id: str) -> None:
    deadline = monotonic() + 10
    while monotonic() < deadline:
        if client.runs.get(thread_id, run_id)["status"] == "running":
            return
        sleep(0.05)
    raise TimeoutError("未观察到第一条运行进入 running 状态")


if __name__ == "__main__":
    client = get_sync_client(url="http://127.0.0.1:2024", api_key=None)
    thread_id = client.threads.create()["thread_id"]
    first = client.runs.create(thread_id, "queue_demo", input={"label": "A"})
    wait_running(client, thread_id, first["run_id"])

    try:
        client.runs.create(
            thread_id, "queue_demo", input={"label": "B"}, multitask_strategy="reject"
        )
    except HTTPStatusError as error:
        if error.response.status_code != 409:
            raise
        print("reject → HTTP", error.response.status_code)
    else:
        raise RuntimeError("第二条运行未按预期拒绝")

    second = client.runs.create(
        thread_id, "queue_demo", input={"label": "B"}, multitask_strategy="enqueue"
    )
    client.runs.join(thread_id, second["run_id"])
    print("enqueue → 执行顺序", client.threads.get_state(thread_id)["values"]["handled"])
```

```text
reject → HTTP 409
enqueue → 执行顺序 ['A', 'B']
```

| 遇到的情况 | 处理方式 |
| --- | --- |
| 同一线程已有未完成运行 | `enqueue` 把新请求排在后面，`reject` 用 HTTP 409 拒绝重叠请求。这里是 Agent Server 提供的调度策略。 |
| 用户重复提交同一份审批 | 用业务操作键保存处理结果。即使第二次请求出现在前一轮结束后，也能识别已经处理的动作。 |
| 用户读取或恢复线程 | 根据登录身份和线程归属、审批角色判断权限。`thread_id` 用来定位线程，服务端仍须验证访问权限。 |

[同线程并发策略](https://docs.langchain.com/langsmith/double-texting) · [认证与权限控制](https://docs.langchain.com/langsmith/auth)
