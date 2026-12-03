---
layout: post
title: "LangChain 学习笔记"
date: 2026-12-02 09:04:00 +0800
categories: ai
keywords: "LangChain, LangGraph, Agent, 记忆, MySQL, RAG"
description: "记录学习 LangChain 的过程，涵盖模型、工具、Agent、中间件、MySQL 记忆和 RAG。"
---

## 一、模型调用

### 环境与 DeepSeek 初始化

创建 `.env` 文件，填写 DeepSeek 的密钥和接口地址。

```dotenv
DEEPSEEK_API_KEY=your-api-key
DEEPSEEK_BASE_URL=https://api.deepseek.com
```

下面是一个简单的调用示例。

```python
import os

from dotenv import load_dotenv
from langchain.chat_models import init_chat_model
from pydantic import SecretStr

load_dotenv(".env")

model = init_chat_model(
    "deepseek-flash",
    model_provider="deepseek",
    api_key=SecretStr(os.environ["DEEPSEEK_API_KEY"]),
    base_url=os.getenv("DEEPSEEK_BASE_URL"),
    timeout=30,
    max_retries=0,
)
answer = model.invoke("用一句话解释 Python 迭代器。")
print(answer.text)
```

### block调用

`model.invoke("用一句话解释 Python 迭代器。")` 把这句话作为用户消息发送，等模型回复后得到一个 `AIMessage`。直接读 `answer.text` 就能取到正文。想看这次请求生成了多少 token，再看 `answer.usage_metadata`。

```python
answer = model.invoke("用一句话解释 Python 迭代器。")
print(answer.text)
# {'input_tokens': 18, 'output_tokens': 25, 'total_tokens': 43}
print(answer.usage_metadata)
```

`usage_metadata` 由模型接口提供，通常包含输入、输出和总 token 数。需要检查完整返回值时，可以用 `answer.model_dump_json(indent=2)` 格式化输出。

### 流式输出

在存有 `.env` 的目录运行下面的代码。逐块打印正文的同时，可以把每个原始块放进列表，再合并成一条消息。

```python
import os

from dotenv import load_dotenv
from langchain.chat_models import init_chat_model
from langchain_core.messages import AIMessageChunk
from pydantic import SecretStr

load_dotenv(".env")

model = init_chat_model(
    "deepseek-flash",
    model_provider="deepseek",
    api_key=SecretStr(os.environ["DEEPSEEK_API_KEY"]),
    base_url=os.getenv("DEEPSEEK_BASE_URL"),
    timeout=30,
    max_retries=0,
)

chunks: list[AIMessageChunk] = []
full_message: AIMessageChunk | None = None
for chunk in model.stream("用三句话介绍 Python 迭代器。"):
    chunks.append(chunk)
    if chunk.text:
        print(chunk.text, end="", flush=True)
    # AIMessageChunk 重写了 __add__，用 + 将两个消息块合并成一个消息块。
    full_message = chunk if full_message is None else full_message + chunk

print()
print([chunk.model_dump(exclude_none=True) for chunk in chunks])
if full_message is not None:
    print(full_message.model_dump_json(indent=2))
```

假设收到文本块「你好」和「，小王」，列表有两个元素，合并结果只有一个消息，其正文是「你好，小王」。`+` 按收到的顺序合并消息片段。原始块列表仍可用来查看每一段分别带了什么。

### 批量调用

下面的代码从 `.env` 初始化模型并提交三个问题。把 `as_completed` 改为 `True` 可以按完成顺序打印。

```python
import os

from dotenv import load_dotenv
from langchain.chat_models import init_chat_model
from langchain_core.runnables import RunnableConfig
from pydantic import SecretStr

load_dotenv(".env")

model = init_chat_model(
    "deepseek-flash",
    model_provider="deepseek",
    api_key=SecretStr(os.environ["DEEPSEEK_API_KEY"]),
    base_url=os.getenv("DEEPSEEK_BASE_URL"),
    timeout=30,
    max_retries=0,
)

prompts = ["一句话解释列表。", "一句话解释字典。", "一句话解释元组。"]
config: RunnableConfig = {"max_concurrency": 2}

as_completed = False

if as_completed:
    for index, response in model.batch_as_completed(prompts, config=config):
        print(prompts[index], response.text)
else:
    responses = model.batch(prompts, config=config)
    for prompt, response in zip(prompts, responses, strict=True):
        print(prompt, response.text)
```

`batch` 的返回顺序与输入一致，`batch_as_completed` 按完成顺序返回结果和原始下标。这里的批量调用是 **LangChain 框架提供的能力**。框架内部为每个输入发起一次普通模型请求，并通过 `max_concurrency` 控制并发数。模型服务端收到的是一条条独立请求。

### 异步调用

`invoke`、`stream` 和 `batch` 的异步形式分别是 `ainvoke`、`astream` 和 `abatch`。下面从 `.env` 初始化模型，再依次运行这三种调用。

```python
import asyncio
import os

from dotenv import load_dotenv
from langchain.chat_models import init_chat_model
from langchain_core.runnables import RunnableConfig
from pydantic import SecretStr

load_dotenv(".env")

model = init_chat_model(
    "deepseek-flash",
    model_provider="deepseek",
    api_key=SecretStr(os.environ["DEEPSEEK_API_KEY"]),
    base_url=os.getenv("DEEPSEEK_BASE_URL"),
    timeout=30,
    max_retries=0,
)


async def main() -> None:
    # 单次调用，等待模型返回完整回复。
    answer = await model.ainvoke("用一句话解释 Python 的协程。")
    print(answer.text)

    # 流式调用，收到一段就输出一段。
    async for chunk in model.astream("用两句话解释 Python 的事件循环。"):
        print(chunk.text, end="", flush=True)
    print()

    # 批量调用，最多并发两个请求，结果仍按输入顺序返回。
    prompts = ["一句话解释列表。", "一句话解释字典。"]
    config: RunnableConfig = {"max_concurrency": 2}
    answers = await model.abatch(prompts, config=config)
    for prompt, answer in zip(prompts, answers, strict=True):
        print(prompt, answer.text)


asyncio.run(main())
```

`ainvoke` 和 `abatch` 用 `await` 等待结果。`astream` 返回异步迭代器，每收到一个消息块，`async for` 就处理一次。在普通 Python 脚本里用 `asyncio.run(main())` 启动协程。在 Jupyter 里可以直接用 `await main()`。

### 超时、重试与备用模型

```python
import os

from dotenv import load_dotenv
from langchain.chat_models import init_chat_model
from openai import APITimeoutError, InternalServerError
from pydantic import SecretStr

load_dotenv(".env")

api_key = SecretStr(os.environ["DEEPSEEK_API_KEY"])
base_url = os.getenv("DEEPSEEK_BASE_URL")

primary_model = init_chat_model(
    "deepseek-flash",
    model_provider="deepseek",
    api_key=api_key,
    base_url=base_url,
    timeout=10,
    max_retries=0,  # 关闭 SDK 自动重试，由下面的 with_retry 控制次数。
)
backup_model = init_chat_model(
    "deepseek-v4-pro",
    model_provider="deepseek",
    api_key=api_key,
    base_url=base_url,
    timeout=15,
    max_retries=0,
)

handled_errors = (APITimeoutError, InternalServerError)

# 总共最多尝试两次主模型，也就是首次调用加一次重试。
primary_with_retry = primary_model.with_retry(
    retry_if_exception_type=handled_errors,
    stop_after_attempt=2,
)

# 两次主模型调用都因为指定异常失败后，再调用备用模型一次。
model = primary_with_retry.with_fallbacks(
    [backup_model],
    exceptions_to_handle=handled_errors,
)

answer = model.invoke("用一句话解释 Python 迭代器。")
print("实际响应模型", answer.response_metadata.get("model_name"))
print(answer.text)
```

| 情况 | 实际调用顺序 |
| --- | --- |
| 主模型第一次成功 | 主模型 → 返回 |
| 主模型第一次超时，第二次成功 | 主模型 → 主模型 → 返回 |
| 主模型连续两次超时或返回 5xx | 主模型 → 主模型 → 备用模型 |
| 出现鉴权错误等其他异常 | 异常直接抛给调用方 |

`max_retries` 是 SDK 的额外重试次数，`stop_after_attempt` 是 LangChain 的总尝试次数。先给主模型套 `with_retry`，再给整体套 `with_fallbacks`，就能让主模型先完成重试。备用模型也失败时，`invoke` 会抛异常。正文为空或答案不合预期时，可以由应用单独校验。

### 调用参数与运行元数据

下面的示例先给模型设置默认参数，然后在一次调用中覆盖它们。回调会在请求开始时打印本次参数和运行标记。

```python
import os

from dotenv import load_dotenv
from langchain.chat_models import init_chat_model
from langchain_core.callbacks import BaseCallbackHandler
from langchain_core.runnables import RunnableConfig
from pydantic import SecretStr


class PrintRunInfo(BaseCallbackHandler):
    def on_chat_model_start(
        self, serialized, messages, *, name=None, tags=None, metadata=None, **kwargs
    ) -> None:
        # 请求开始时，LangChain 会把本次调用的信息传给回调。
        print("运行名称", name)
        print("标签", tags)
        print("自定义元数据", {"lesson": (metadata or {}).get("lesson")})

        params = kwargs.get("invocation_params", {})
        print("本次模型参数", {
            "temperature": params.get("temperature"),
            "max_tokens": params.get("max_tokens"),
        })


load_dotenv(".env")

model = init_chat_model(
    "deepseek-flash",
    model_provider="deepseek",
    api_key=SecretStr(os.environ["DEEPSEEK_API_KEY"]),
    base_url=os.getenv("DEEPSEEK_BASE_URL"),
    temperature=0.2,
    max_tokens=256,
    # DeepSeek 非思考模式下才使用 temperature。
    extra_body={"thinking": {"type": "disabled"}},
    # 声明哪些模型参数可以通过 config 临时覆盖。
    configurable_fields=("temperature", "max_tokens"),
)

config: RunnableConfig = {
    # 这些字段由 LangChain 使用，回调里可以直接读到。
    "run_name": "explain-python-dict",
    "tags": ["python", "example"],
    "metadata": {"lesson": "runtime-config"},
    "callbacks": [PrintRunInfo()],
    # 本次请求覆盖默认值。temperature 控制随机性，max_tokens 限制输出 token 数。
    "configurable": {"temperature": 0.8, "max_tokens": 128},
}

answer = model.invoke("用一句带比喻的话解释 Python 字典。", config=config)
print("回复正文", answer.text)
print("响应模型", answer.response_metadata.get("model_name"))
```

回调的示例输出如下。

```text
运行名称 explain-python-dict
标签 ['python', 'example']
自定义元数据 {'lesson': 'runtime-config'}
本次模型参数 {'temperature': 0.8, 'max_tokens': 128}
```

`temperature` 和 `max_tokens` 随请求发给 DeepSeek。下次直接调用 `model.invoke(...)` 时会使用默认的 `0.2` 和 `256`。`run_name`、`tags` 和 `metadata` 用于标记 LangChain 的这次运行，可以在 `metadata` 里添加自定义键。`answer.response_metadata` 保存的是这次响应的模型名等信息。



## 二、消息与提示词模板

### 消息类型

传入字符串时，LangChain 会把它作为用户消息。需要设置回答风格或提供之前的问答时，可以传入消息列表，为每条消息指定角色。

| 消息 | 用途 |
| --- | --- |
| `SystemMessage` | 放系统指令，例如「用一句话回答」。 |
| `HumanMessage` | 放用户提出的问题。 |
| `AIMessage` | 表示模型的回复，正文可以通过 `text` 读取。 |

先直接构造三条消息，看看它们的角色和正文。这里的 `AIMessage` 是手工写的示例回复。

```python
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage

messages = [
    SystemMessage("用一句话回答。"),
    HumanMessage("什么是迭代器？"),
    AIMessage("迭代器可以逐个取出元素。"),
]

# system 用一句话回答。
# human 什么是迭代器？
# ai 迭代器可以逐个取出元素。
for message in messages:
    print(message.type, message.text)
```

### 多轮对话与历史消息

先告诉模型「我叫小王」，再问「我叫什么名字？」。第二次调用时，把上一轮的用户消息和模型回复一起发过去，模型才能读到名字。

```python
import os

from dotenv import load_dotenv
from langchain.chat_models import init_chat_model
from langchain_core.messages import BaseMessage, HumanMessage, SystemMessage
from pydantic import SecretStr

load_dotenv(".env")

model = init_chat_model(
    "deepseek-flash",
    model_provider="deepseek",
    api_key=SecretStr(os.environ["DEEPSEEK_API_KEY"]),
    base_url=os.getenv("DEEPSEEK_BASE_URL"),
    timeout=30,
    max_retries=0,
)

messages: list[BaseMessage] = [
    SystemMessage("你是学习助手，请用一句话回答。"),
    HumanMessage("我叫小王。"),
]
first_answer = model.invoke(messages)
messages.append(first_answer)

messages.append(HumanMessage("我叫什么名字？"))
second_answer = model.invoke(messages)
messages.append(second_answer)

# 示例输出
# 你好，小王！
# 你叫小王。
print(first_answer.text)
print(second_answer.text)
```

`messages` 由应用维护。每一轮把新问题追加到末尾，收到回复后再把回复追加进去。可以直接把这个例子复制到 Python 文件，在 `.env` 所在目录运行。

### ChatPromptTemplate

当消息格式固定、内容又要随调用变化时，可以用 `ChatPromptTemplate`。例如系统指令里留一个 `{subject}`，用户消息里留一个 `{question}`，调用时再填进去。

```python
from langchain_core.prompts import ChatPromptTemplate

prompt = ChatPromptTemplate.from_messages([
    ("system", "你是 {subject} 学习助手。"),
    ("human", "{question}"),
])

prompt_value = prompt.invoke({
    "subject": "Python",
    "question": "什么是迭代器？",
})

# system 你是 Python 学习助手。
# human 什么是迭代器？
for message in prompt_value.to_messages():
    print(message.type, message.text)
```

这里的 `prompt.invoke()` 只负责填模板，返回 `ChatPromptValue`。用 `to_messages()` 可以查看生成的消息列表。如果学科始终是 Python，可以先用 `prompt.partial(subject="Python")` 固定这个变量，后续每次只传 `question`。

### MessagesPlaceholder

普通的 `{question}` 把一段文字填进一条消息。`MessagesPlaceholder("history")` 会在指定位置插入一组已有消息，每条消息仍保留原来的角色。下面把上一轮的问答插到系统指令和最新问题之间。

```python
from langchain_core.messages import AIMessage, HumanMessage
from langchain_core.prompts import ChatPromptTemplate, MessagesPlaceholder

prompt = ChatPromptTemplate.from_messages([
    ("system", "你是学习助手，请用一句话回答。"),
    MessagesPlaceholder("history", optional=True),
    ("human", "{question}"),
])

history = [
    HumanMessage("我叫小王。"),
    AIMessage("你好，小王！"),
]
prompt_value = prompt.invoke({
    "history": history,
    "question": "我叫什么名字？",
})

# system 你是学习助手，请用一句话回答。
# human 我叫小王。
# ai 你好，小王！
# human 我叫什么名字？
for message in prompt_value.to_messages():
    print(message.type, message.text)
```

设置 `optional=True` 后，第一轮可以只传 `question`。有历史时传入 `history`。要发给模型，可以像前面的多轮对话一样，把生成的消息列表传给聊天模型的 `invoke()`。

### 图片消息

一条用户消息可以只有一段文字，也可以包含文字和图片。`content` 保存消息内容，`text` 取出其中的文字，`content_blocks` 按块保留类型。下面只构造消息并查看字段，可以离线运行。

```python
from langchain_core.messages import HumanMessage

plain_message = HumanMessage("描述一下这张图。")
image_message = HumanMessage(content_blocks=[
    {"type": "text", "text": "描述一下这张图。"},
    {"type": "image", "url": "https://example.com/book.png"},
])

print(plain_message.content)
print(plain_message.content_blocks)
print(image_message.text)
print([block["type"] for block in image_message.content_blocks])
```

图像地址是用来展示消息结构的占位值。实际发送时，使用可访问的图片，并确认当前模型和接口支持图片输入。



## 三、工具定义与执行

### 定义工具

工具是应用提供的函数，可以用来查数据、做计算或执行业务操作。先用 `@tool` 包装一个 Python 函数，再用 `invoke()` 在本地执行。

```python
from langchain_core.tools import tool


@tool(description="查询指定图书的库存。")
def check_stock(title: str) -> str:
    stock = {"Python 入门": 3}
    return f"《{title}》库存 {stock.get(title, 0)} 本。"

# 《Python 入门》库存 3 本。
print(check_stock.invoke({"title": "Python 入门"}))
```

`@tool` 根据函数的参数名和类型注解生成参数结构。工具的 `description` 告诉模型这个工具能做什么。上面的 `invoke()` 直接执行 Python 函数，可以离线运行。

### 参数校验

需要限制参数范围时，可以用 `args_schema` 指定 Pydantic 模型。比如阅读页码从 1 开始，省略图书版本时默认使用纸质版。

```python
from langchain_core.tools import tool
from pydantic import BaseModel, Field, ValidationError


class ReadingPosition(BaseModel):
    page: int = Field(ge=1, description="已经读到的页码，从 1 开始")
    edition: str = Field(default="纸质版", description="图书版本")


@tool(args_schema=ReadingPosition, description="把阅读进度格式化为一句话。")
def format_reading_position(page: int, edition: str = "纸质版") -> str:
    return f"{edition}第 {page} 页"


print(format_reading_position.invoke({"page": 28}))

try:
    format_reading_position.invoke({"page": 0})
except ValidationError as error:
    print("校验失败的字段", error.errors()[0]["loc"][0])
```

`Field(description=...)` 给模型提供填写说明，`ge=1` 在本地校验参数。`page=0` 会在进入工具函数前失败。

### 参数结构

业务函数可以直接接收 `ReadingPosition`。工具入口有两种写法，可以把字段平铺给模型，也可以把它们放在一个 `position` 对象里。

```python
from langchain_core.tools import tool
from pydantic import BaseModel, Field


class ReadingPosition(BaseModel):
    page: int = Field(ge=1, description="已经读到的页码")
    edition: str = Field(default="纸质版", description="图书版本")


def render_position(position: ReadingPosition) -> str:
    return f"{position.edition}第 {position.page} 页"


@tool(args_schema=ReadingPosition, description="根据页码和版本格式化阅读进度。")
def format_flat(page: int, edition: str = "纸质版") -> str:
    return render_position(ReadingPosition(page=page, edition=edition))


@tool(description="根据阅读进度对象格式化阅读进度。")
def format_nested(position: ReadingPosition) -> str:
    return render_position(position)


print(format_flat.invoke({"page": 28, "edition": "电子版"}))
print(format_nested.invoke({"position": {"page": 28, "edition": "电子版"}}))
```

`format_flat` 的参数是 `page`、`edition`，入口负责构造业务对象。`format_nested` 由函数签名推导出 `position` 字段，执行前会把内层字典校验成 `ReadingPosition`。给只有 `position` 形参的函数设置 `args_schema=ReadingPosition` 会造成参数不匹配，因为这个 schema 展开后是两个关键字参数。

### 调用与回传

`bind_tools()` 把工具的名称、说明和参数结构交给模型。模型决定查库存时，会在 `AIMessage.tool_calls` 中返回工具名称、参数和调用 ID。Python 执行工具后把结果发回，模型再据此回答。

```python
import os

from dotenv import load_dotenv
from langchain.chat_models import init_chat_model
from langchain_core.messages import BaseMessage, HumanMessage
from langchain_core.tools import tool
from pydantic import SecretStr


@tool(description="查询指定图书的库存。")
def check_stock(title: str) -> str:
    stock = {"Python 入门": 3}
    return f"《{title}》库存 {stock.get(title, 0)} 本。"


load_dotenv(".env")
model = init_chat_model(
    "deepseek-flash",
    model_provider="deepseek",
    api_key=SecretStr(os.environ["DEEPSEEK_API_KEY"]),
    base_url=os.getenv("DEEPSEEK_BASE_URL"),
    timeout=30,
    max_retries=0,
    extra_body={"thinking": {"type": "disabled"}},
)

tools_by_name = {check_stock.name: check_stock}
model_with_tools = model.bind_tools([check_stock])

messages: list[BaseMessage] = [
    HumanMessage("请用库存工具查询《Python 入门》还有几本。"),
]
tool_request = model_with_tools.invoke(messages)
messages.append(tool_request)

for call in tool_request.tool_calls:
    print("工具请求", call["name"], call["args"], call["id"])
    # 传入完整 ToolCall，LangChain 会用同一个 ID 构造 ToolMessage。
    tool_message = tools_by_name[call["name"]].invoke(call)
    print("工具结果", tool_message.tool_call_id, tool_message.content)
    messages.append(tool_message)

# 有工具结果时，把原问题、工具请求和工具结果一起发回模型。
answer = model.invoke(messages) if tool_request.tool_calls else tool_request
print("最终回复", answer.text)
```

传入 `call["args"]` 可以直接取得函数返回值。传入完整的 `ToolCall`，工具会返回 `ToolMessage`，其中的 `tool_call_id` 对应模型给出的调用 ID。同一条模型消息可以请求多个工具，循环会为每个请求追加一条工具结果。流式调用时参数可能分散在多个消息片段中，等片段合并成完整请求后再执行。

### 工具选择

传给 `bind_tools()` 的工具列表决定模型能看到哪些工具，`tool_choice` 决定它怎样选择。

```python
import os

from dotenv import load_dotenv
from langchain.chat_models import init_chat_model
from langchain_core.tools import tool
from pydantic import SecretStr


@tool(description="查询指定图书的库存。")
def check_stock(title: str) -> str:
    stock = {"Python 入门": 3}
    return f"《{title}》库存 {stock.get(title, 0)} 本。"


@tool(description="查询图书馆的开放时间。")
def get_opening_hours() -> str:
    return "09:00 至 18:00。"


load_dotenv(".env")
model = init_chat_model(
    "deepseek-flash",
    model_provider="deepseek",
    api_key=SecretStr(os.environ["DEEPSEEK_API_KEY"]),
    base_url=os.getenv("DEEPSEEK_BASE_URL"),
    timeout=30,
    max_retries=0,
    # DeepSeek 使用 required 或指定工具名时需要关闭思考模式。
    extra_body={"thinking": {"type": "disabled"}},
)

# 改成 "auto"、"none" 或 "required" 可以观察不同的选择策略。
choice = check_stock.name
bound_model = model.bind_tools([check_stock, get_opening_hours], tool_choice=choice)

answer = bound_model.invoke("《Python 入门》还有库存吗？")
print(answer.tool_calls)
```

| `tool_choice` | 模型如何选择 |
| --- | --- |
| `"auto"` | 可以直接回答，也可以请求调用工具。默认值。 |
| `"none"` | 直接生成回复，`tool_calls` 为空。 |
| `"required"` | 至少请求调用一个工具。 |
| 指定工具名 | 请求调用这个工具。 |

### 错误处理

用除法区分两种失败。传入「三」时，参数校验失败，函数还没执行。传入 0 时，参数类型通过了校验，函数执行时发现除数为零。

```python
from langchain_core.messages import ToolCall
from langchain_core.tools import ToolException, tool


@tool(description="计算 a 除以 b。")
def divide(a: float, b: float) -> float:
    if b == 0:
        raise ToolException("除数不能为零，请修改 b 后再试。")
    return a / b


def format_validation_error(error) -> str:
    details = []
    for issue in error.errors():
        field = ".".join(str(part) for part in issue["loc"])
        details.append(f"{field}：{issue['msg']}")
    return "\n".join(details)


# 将预期的执行错误和参数校验错误转成可回传的工具消息。
divide.handle_tool_error = True
divide.handle_validation_error = format_validation_error

calls: list[ToolCall] = [
    {"name": divide.name, "args": {"a": 12, "b": 3}, "id": "call_ok", "type": "tool_call"},
    {"name": divide.name, "args": {"a": 12, "b": 0}, "id": "call_zero", "type": "tool_call"},
    {"name": divide.name, "args": {"a": 12, "b": "三"}, "id": "call_invalid", "type": "tool_call"},
]
for call in calls:
    result = divide.invoke(call)
    print(result.tool_call_id, result.status, result.content)

# call_ok success 4.0
# call_zero error 除数不能为零，请修改 b 后再试。
# call_invalid error b：Input should be a valid number, unable to parse string as a number
```

直接调用工具时，未设置处理器的校验异常和 `ToolException` 会抛给调用方。设置 `handle_tool_error=True` 会使用 `ToolException` 中的错误说明。设置 `handle_validation_error` 后，可以动态返回出错字段和原因，供模型下一次修正参数。



## 四、结构化输出

### 定义结构

如果程序要把图书信息写入数据库，可以先定义三个字段。书名和作者是字符串，出版年份是正整数。Pydantic 的 `BookInfo` 同时描述这些字段，并校验进入程序的数据。

```python
from pydantic import BaseModel, Field


class BookInfo(BaseModel):
    title: str = Field(description="书名")
    author: str = Field(description="作者")
    year: int = Field(ge=1, description="出版年份")


book = BookInfo.model_validate({
    "title": "海底两万里",
    "author": "儒勒·凡尔纳",
    "year": 1870,
})

print(book.year)
print(book.model_dump())
```

上面的字典由我们手写。接下来让模型从原文提取同样的三个字段，再由 LangChain 把结果解析成 `BookInfo`。下面三种模型调用示例都可以单独复制到 Python 文件，在 `.env` 所在目录运行。

### 工具调用

`with_structured_output(BookInfo, method="function_calling")` 把 `BookInfo` 的字段描述作为工具定义发给模型。模型把书名、作者和年份填进工具调用的参数，LangChain 读取这些参数并用 Pydantic 校验。这里由参数承载输出，因此无需定义一个要执行的 Python 工具函数。

```python
import os

from dotenv import load_dotenv
from langchain.chat_models import init_chat_model
from pydantic import BaseModel, Field, SecretStr


class BookInfo(BaseModel):
    title: str = Field(description="书名")
    author: str = Field(description="作者")
    year: int = Field(ge=1, description="出版年份")


load_dotenv(".env")
model = init_chat_model(
    "deepseek-flash",
    model_provider="deepseek",
    api_key=SecretStr(os.environ["DEEPSEEK_API_KEY"]),
    base_url=os.getenv("DEEPSEEK_BASE_URL"),
    timeout=30,
    max_retries=0,
    extra_body={"thinking": {"type": "disabled"}},
)

extractor = model.with_structured_output(BookInfo, method="function_calling")
book = extractor.invoke("提取图书信息：《海底两万里》由儒勒·凡尔纳创作，1870 年出版。")
if not isinstance(book, BookInfo):
    raise ValueError("模型没有返回可用的图书信息。")

# {'title': '海底两万里', 'author': '儒勒·凡尔纳', 'year': 1870}
print(book.model_dump())
```

### JSON 模式

`json_mode` 让模型把数据写入回复正文。把字段要求和 JSON 示例写进提示词，LangChain 收到正文后会解析 JSON，再根据 `BookInfo` 校验字段。

```python
import os

from dotenv import load_dotenv
from langchain.chat_models import init_chat_model
from openai import LengthFinishReasonError
from pydantic import BaseModel, Field, SecretStr


class BookInfo(BaseModel):
    title: str = Field(description="书名")
    author: str = Field(description="作者")
    year: int = Field(ge=1, description="出版年份")


load_dotenv(".env")
model = init_chat_model(
    "deepseek-flash",
    model_provider="deepseek",
    api_key=SecretStr(os.environ["DEEPSEEK_API_KEY"]),
    base_url=os.getenv("DEEPSEEK_BASE_URL"),
    timeout=30,
    max_retries=0,
    extra_body={"thinking": {"type": "disabled"}},
)

extractor = model.with_structured_output(
    BookInfo,
    method="json_mode",
    include_raw=True,
)
try:
    result = extractor.invoke(
        '提取书名、作者、出版年份。只输出 JSON 对象，'
        '格式示例 {"title": "示例书名", "author": "示例作者", "year": 2000}。'
        '原文：《海底两万里》由儒勒·凡尔纳创作，1870 年出版。'
    )
except LengthFinishReasonError:
    print("输出达到长度上限，无法取得完整 JSON。")
else:
    if not isinstance(result, dict):
        raise TypeError("预期得到含原始回复和解析结果的字典。")

    raw = result["raw"]
    book = result["parsed"]
    print("原始 JSON", repr(raw.text))

    if not raw.text.strip():
        print("模型返回了空白正文。")
    elif isinstance(book, BookInfo):
        # 解析结果 {'title': '海底两万里', 'author': '儒勒·凡尔纳', 'year': 1870}
        print("解析结果", book.model_dump())
    else:
        print("校验失败", result["parsing_error"])
```

#### JSON 模式的工作原理

1. **LangChain 组装请求。** `method="json_mode"` 会在 Chat Completions 请求里添加 `"response_format": {"type": "json_object"}`。书名、作者和年份的要求来自我们写在 `messages` 里的提示词。上面的 `BookInfo` 用于本地解析，`year >= 1` 这样的约束留在应用端。
2. **DeepSeek 生成 JSON 正文。** `json_object` 约束的是回复的 JSON 格式。例如服务端仍可能返回 `{"title": "海底两万里", "author": "儒勒·凡尔纳"}`。这段正文可以解析成 JSON 对象，但缺少 `BookInfo` 要求的 `year`。
3. **LangChain 在本地解析并调用 Pydantic。** `PydanticOutputParser` 先把 `AIMessage` 的正文解析成字典，再调用 `BookInfo.model_validate(data)`。通过时得到 `BookInfo`。像上面的缺字段情况，设置了 `include_raw=True` 后，`raw` 保留原消息，`parsed` 是 `None`，`parsing_error` 带有缺少 `year` 的错误。

如果 DeepSeek 返回的正文只有空白，上面的代码会在读取 `raw` 后识别它。如果返回 `finish_reason="length"`，当前示例所用的 OpenAI 兼容 SDK 会在读取响应时抛出 `LengthFinishReasonError`，这时 `invoke()` 还没有返回 `result`。因此截断异常在调用处捕获，`parsing_error` 用于查看已经取得原始消息后的本地解析错误。

### JSON Schema

`json_schema` 把字段结构发给服务端，让服务端按 Schema 生成。

```python
import os

from dotenv import load_dotenv
from langchain.chat_models import init_chat_model
from pydantic import BaseModel, Field, SecretStr


class BookInfo(BaseModel):
    title: str = Field(description="书名")
    author: str = Field(description="作者")
    year: int = Field(description="出版年份")


load_dotenv(".env")
model = init_chat_model(
    "deepseek-flash",
    model_provider="openai",
    api_key=SecretStr(os.environ["DEEPSEEK_API_KEY"]),
    base_url=os.getenv("DEEPSEEK_BASE_URL", "https://api.deepseek.com"),
    use_responses_api=True,
    reasoning={"effort": "none"},
    timeout=30,
    max_retries=0,
)

extractor = model.with_structured_output(BookInfo, method="json_schema", strict=True)
book = extractor.invoke("提取图书信息：《海底两万里》由儒勒·凡尔纳创作，1870 年出版。")
if not isinstance(book, BookInfo):
    raise ValueError("模型没有返回可用的图书信息。")

# {'title': '海底两万里', 'author': '儒勒·凡尔纳', 'year': 1870}
print(book.model_dump())
```

### 错误处理

启用 `include_raw=True` 后，解析阶段有问题时可以查看完整返回。超时、鉴权失败和服务端拒绝 Schema 发生在请求阶段，错误会在 `invoke()` 抛出。关闭 `include_raw` 时，解析异常通常也会直接抛出。

| 字段 | 内容 |
| --- | --- |
| `raw` | 原始模型消息，可以检查正文、工具参数和终止信息。 |
| `parsed` | 解析后的对象。解析失败或没提取到对象时可能为 `None`。 |
| `parsing_error` | 解析异常。若没有提取到数据，仍要检查 `parsed`，该字段可能为空。 |

下面用固定 JSON 在本地复现缺少年份和字段类型错误。两条输入都符合 JSON 语法，都会在 Pydantic 校验阶段失败。

```python
from pydantic import BaseModel, Field, ValidationError


class BookInfo(BaseModel):
    title: str
    author: str
    year: int = Field(ge=1)


samples = [
    '{"title": "海底两万里", "author": "儒勒·凡尔纳"}',
    '{"title": "海底两万里", "author": "儒勒·凡尔纳", "year": "未知"}',
]

for raw_json in samples:
    try:
        print(BookInfo.model_validate_json(raw_json))
    except ValidationError as error:
        for issue in error.errors():
            print(issue["loc"][0], issue["type"])
```

年份填成 `1970` 也能通过类型校验，应用仍可对照原文检查是否应该是 `1870`。返回截断时，先看输出上限和终止信息。遇到可恢复的问题，再决定是否调整提示词或进行有限重试。



## 五、Agent 执行过程

### 工具循环

在工具章节，用 `bind_tools()` 拿到工具请求后，由 Python 代码执行工具并回传。用 `create_agent()` 时，可以把模型、工具和系统指令交给 Agent，它来执行这段循环。下面演示先查单价，再算三本书的总价。

```python
import os

from dotenv import load_dotenv
from langchain.agents import create_agent
from langchain.chat_models import init_chat_model
from langchain_core.messages import AIMessage, HumanMessage
from langchain_core.runnables import RunnableConfig
from langchain_core.tools import tool
from pydantic import SecretStr


@tool(description="按书名查询图书单价，单位为元。")
def get_price(title: str) -> str:
    price = {"Python 入门": 39}.get(title)
    return f"单价 {price} 元" if price is not None else "目录中没有这本书。"


@tool(description="根据已查到的单价和购买数量计算总价，单位为元。")
def total_price(price: int, count: int) -> int:
    return price * count


load_dotenv(".env")
model = init_chat_model(
    "deepseek-flash",
    model_provider="deepseek",
    api_key=SecretStr(os.environ["DEEPSEEK_API_KEY"]),
    base_url=os.getenv("DEEPSEEK_BASE_URL"),
    timeout=30,
    max_retries=0,
    extra_body={"thinking": {"type": "disabled"}},
)

agent = create_agent(
    model=model,
    tools=[get_price, total_price],
    system_prompt="先调用 get_price 查单价，再调用 total_price 算总价。如果没有单价，就说明查不到。",
)
config: RunnableConfig = {"recursion_limit": 12}
result = agent.invoke(
    {"messages": [HumanMessage("买 3 本《Python 入门》要多少钱？")]},
    config=config,
)

for message in result["messages"]:
    if isinstance(message, AIMessage) and message.tool_calls:
        for call in message.tool_calls:
            print("模型请求", call["name"], call["args"])
    else:
        print(type(message).__name__, message.text)

last = result["messages"][-1]
if isinstance(last, AIMessage):
    print("最终答复", last.text)
```

```text
HumanMessage 买 3 本《Python 入门》要多少钱？
模型请求 get_price {'title': 'Python 入门'}
ToolMessage 单价 39 元
模型请求 total_price {'price': 39, 'count': 3}
ToolMessage 117
AIMessage 一共 117 元。
最终答复 一共 117 元。
```

`agent.invoke()` 返回运行结束时的状态。这里的 `result["messages"]` 是消息列表，包括用户问题、工具请求、工具结果和最后的回复。模型可以发起下一次工具请求，也可以用一条普通回复结束。上面的正常路径里，最后一条消息是可以展示的 `AIMessage`。

### 超步限制

上面的节点顺序可以拆成五步。

| 步骤 | 节点 | 这一轮做了什么 |
| --- | --- | --- |
| 1 | `model` | 在 `AIMessage.tool_calls` 中请求查询单价。 |
| 2 | `tools` | 执行 `get_price`，将单价写入 `ToolMessage`。 |
| 3 | `model` | 读取单价并请求计算总价。 |
| 4 | `tools` | 执行 `total_price`，写入计算结果。 |
| 5 | `model` | 根据工具结果给出最后的回复。 |

`tool_calls` 是模型这一步的输出。工具执行发生在下一步。同一个超步可以执行多项并行任务，例如模型一次请求查询两本书的单价，两个查询可以落在同一个工具超步里。

`recursion_limit` 写在 `config` 的顶层，用来限制图在一次运行中能推进的超步。可以把上面示例的值改成 `1`，让查到一半的运行触发 `GraphRecursionError`。后面接入中间件时，其中一些钩子也会作为图节点运行。 [LangGraph 图执行和超步限制](https://docs.langchain.com/oss/python/langgraph/graph-api#recursion-limit)

### 结构化返回

上一章用 `with_structured_output()` 给一次模型调用设置返回结构。Agent 的 `response_format` 约束的是整次运行的最终结果。Agent 可以先用普通工具取数据，最后把对象放在 `result["structured_response"]`。

#### ToolStrategy

下面先用 `check_stock` 查库存。最终的 `StockResult` 由模型通过结构化输出工具提交，LangChain 校验后把它写入状态。

```python
import os

from dotenv import load_dotenv
from langchain.agents import create_agent
from langchain.agents.structured_output import ToolStrategy
from langchain.chat_models import init_chat_model
from langchain_core.messages import HumanMessage
from langchain_core.tools import tool
from pydantic import BaseModel, Field, SecretStr


class StockResult(BaseModel):
    title: str = Field(description="图书名称")
    available: int = Field(ge=0, description="库存本数")


@tool(description="查询指定图书的库存本数。")
def check_stock(title: str) -> int:
    return {"Python 入门": 3}.get(title, 0)


load_dotenv(".env")
model = init_chat_model(
    "deepseek-flash",
    model_provider="deepseek",
    api_key=SecretStr(os.environ["DEEPSEEK_API_KEY"]),
    base_url=os.getenv("DEEPSEEK_BASE_URL"),
    timeout=30,
    max_retries=0,
    extra_body={"thinking": {"type": "disabled"}},
)

agent = create_agent(
    model=model,
    tools=[check_stock],
    system_prompt="先调用 check_stock 查库存，再提交书名和库存本数。",
    response_format=ToolStrategy(StockResult),
)
result = agent.invoke({"messages": [HumanMessage("《Python 入门》还有几本？")]})
stock = result.get("structured_response")
if not isinstance(stock, StockResult):
    raise RuntimeError("Agent 没有返回库存对象。")

print(stock.model_dump())
# {'title': 'Python 入门', 'available': 3}
```

`check_stock` 负责查数据，`ToolStrategy` 提供的输出工具负责收集最终字段。应用从 `structured_response` 读对象。

#### ProviderStrategy

接口支持原生 JSON Schema 时，可以使用 `ProviderStrategy`。

```python
import os

from dotenv import load_dotenv
from langchain.agents import create_agent
from langchain.agents.structured_output import ProviderStrategy
from langchain.chat_models import init_chat_model
from langchain_core.messages import HumanMessage
from pydantic import BaseModel, ConfigDict, Field, SecretStr


class BookInfo(BaseModel):
    model_config = ConfigDict(extra="forbid")

    title: str = Field(description="图书名称")
    year: int = Field(description="出版年份")


load_dotenv(".env")
model = init_chat_model(
    "deepseek-flash",
    model_provider="openai",
    api_key=SecretStr(os.environ["DEEPSEEK_API_KEY"]),
    base_url=os.getenv("DEEPSEEK_BASE_URL"),
    use_responses_api=True,
    reasoning={"effort": "none"},
    timeout=30,
    max_retries=0,
)

agent = create_agent(
    model=model,
    tools=[],
    system_prompt="从原文提取书名和出版年份。",
    response_format=ProviderStrategy(BookInfo, strict=True),
)
result = agent.invoke({"messages": [HumanMessage("《海底两万里》于 1870 年出版。")]})
book = result.get("structured_response")
if not isinstance(book, BookInfo):
    raise RuntimeError("Agent 没有返回图书对象。")

print(book.model_dump())
# {'title': '海底两万里', 'year': 1870}
```

直接配置 `response_format=BookInfo` 时，LangChain 会根据模型能力选策略。需要准确控制请求走哪种路径时，可以像上面一样显式指定。Agent 同时使用普通工具和原生结构化输出时，还需要确认接口支持两者一起使用。

### 工具直接返回

如果工具已经能构造完整的业务结果，可以用 `return_direct=True` 让 Agent 在工具执行后结束。下面让模型提取部门和金额，工具查成本中心并组装报销记录。

```python
import os
from typing import Literal

from dotenv import load_dotenv
from langchain.agents import create_agent
from langchain.chat_models import init_chat_model
from langchain_core.messages import HumanMessage, ToolMessage
from langchain_core.tools import tool
from pydantic import PositiveInt, SecretStr


@tool(
    description="根据部门和金额组装报销记录。",
    response_format="content_and_artifact",
    return_direct=True,
)
def build_expense(
    department: Literal["研发部", "运营部"], amount: PositiveInt
) -> tuple[str, dict[str, str | int]]:
    cost_center = {"研发部": "ENG-001", "运营部": "OPS-001"}[department]
    record = {"amount": amount, "cost_center": cost_center}
    return "报销记录已生成。", record


load_dotenv(".env")
model = init_chat_model(
    "deepseek-flash",
    model_provider="deepseek",
    api_key=SecretStr(os.environ["DEEPSEEK_API_KEY"]),
    base_url=os.getenv("DEEPSEEK_BASE_URL"),
    timeout=30,
    max_retries=0,
    extra_body={"thinking": {"type": "disabled"}},
)

agent = create_agent(
    model=model,
    tools=[build_expense],
    system_prompt="提取部门和报销金额，调用一次 build_expense。",
)
result = agent.invoke({"messages": [HumanMessage("研发部报销 58 元。")]})

print([type(message).__name__ for message in result["messages"]])
last = result["messages"][-1]
if isinstance(last, ToolMessage) and last.status == "success":
    print(last.content)
    print(last.artifact)
else:
    raise RuntimeError("没有取得报销工具的成功结果。")

# 示例输出
# ['HumanMessage', 'AIMessage', 'ToolMessage']
# 报销记录已生成。
# {'amount': 58, 'cost_center': 'ENG-001'}
```

`response_format="content_and_artifact"` 规定工具返回一个二元组 `(content, artifact)`。Agent 执行工具时，LangChain 把这两部分装进同一条 `ToolMessage`。

- `ToolMessage.content` 放文字结果。这里是「报销记录已生成。」。应用可以显示这段文字，Agent 继续调用模型时也会把它作为工具结果发回。
- `ToolMessage.artifact` 放应用要使用的数据。这里是包含金额和成本中心的字典，Python 可以直接取值、填表或保存。

这条 `ToolMessage` 会追加到 Agent 的 `state["messages"]`。如果流程中还有一个后续工具，等前一个工具的结果写入状态后，它可以通过 `runtime.state["messages"]` 找到对应的 `ToolMessage`，再读取 `.artifact`。这里的 `runtime` 是框架注入的 `ToolRuntime`。

`return_direct=True` 控制的是执行流程。这个例子中，报销工具执行后 Agent 就结束了，应用直接从 `result["messages"][-1].artifact` 读取报销记录。

### 流式事件

`invoke()` 等整次运行结束再返回结果。`stream()` 可以边运行边读事件。下面用同一次流式调用观察模型文本、工具进度和最后的状态。

| 模式 | 返回内容 |
| --- | --- |
| `messages` | 模型消息片段和相关元数据。 |
| `updates` | 执行节点提交的增量，包含节点名。 |
| `custom` | 工具通过 `get_stream_writer()` 主动发出的进度。 |
| `values` | 每一步之后的完整状态，最后一次可用来读取最终消息。 |

```python
import os

from dotenv import load_dotenv
from langchain.agents import create_agent
from langchain.chat_models import init_chat_model
from langchain_core.messages import AIMessageChunk, HumanMessage
from langchain_core.runnables import RunnableConfig
from langchain_core.tools import tool
from langgraph.config import get_stream_writer
from langgraph.types import StreamMode
from pydantic import SecretStr


@tool(description="查询图书馆还剩几本书可借。")
def available_copies(title: str) -> str:
    writer = get_stream_writer()
    writer(f"正在查《{title}》")
    count = {"Python 入门": 2}.get(title, 0)
    return f"《{title}》可借 {count} 本。"


load_dotenv(".env")
model = init_chat_model(
    "deepseek-flash",
    model_provider="deepseek",
    api_key=SecretStr(os.environ["DEEPSEEK_API_KEY"]),
    base_url=os.getenv("DEEPSEEK_BASE_URL"),
    timeout=30,
    max_retries=0,
    extra_body={"thinking": {"type": "disabled"}},
)

agent = create_agent(
    model=model,
    tools=[available_copies],
    system_prompt="先查可借数量，再根据工具结果回答。",
)
config: RunnableConfig = {"recursion_limit": 12}
modes: list[StreamMode] = ["messages", "updates", "custom", "values"]
final_state = None
for part in agent.stream(
    {"messages": [HumanMessage("《Python 入门》还能借到吗？")]},
    config=config,
    stream_mode=modes,
    version="v2",
):
    if part["type"] == "messages":
        chunk, _metadata = part["data"]
        if isinstance(chunk, AIMessageChunk) and chunk.text:
            print(chunk.text, end="", flush=True)
    elif part["type"] == "updates":
        for node in part["data"]:
            print(f"\n节点更新 {node}")
    elif part["type"] == "custom":
        print(f"\n工具进度 {part['data']}")
    elif part["type"] == "values":
        final_state = part["data"]

if final_state is not None:
    print("\n最终回复", final_state["messages"][-1].text)
```

例如一次成功的查询会收到模型节点更新、工具发出的「正在查《Python 入门》」、工具节点更新和后续的回复片段。最后从 `values` 拿到完整回复「《Python 入门》可借 2 本。」。`version="v2"` 将每条事件组织为 `type`、`ns` 和 `data`。可以用 `type` 分支处理不同模式。



## 六、中间件

中间件注册在 `create_agent(middleware=[...])` 里。它会在 Agent 运行、调用模型或执行工具时插入处理逻辑。 [LangChain 中间件概览](https://docs.langchain.com/oss/python/langchain/middleware/overview)

### 执行顺序

| 钩子 | 什么时候执行 |
| --- | --- |
| `before_agent` / `after_agent` | 整次运行开始和结束时。 |
| `before_model` / `after_model` | 模型节点的前后。工具执行后如果又回到模型节点，还会经过这组钩子。 |
| `wrap_model_call` | 包住一次模型调用。可以在调用 `handler(request)` 前修改请求，也可以在其返回后处理结果。 |
| `wrap_tool_call` | 包住一次具体工具调用，适合记录耗时或处理错误。 |

下面用固定回复打印一次模型调用的顺序。

```python
from langchain.agents import create_agent
from langchain.agents.middleware import after_model, before_model, wrap_model_call
from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
from langchain_core.messages import AIMessage, HumanMessage


@before_model
def log_before(state, runtime) -> None:
    print("1. 进入模型节点前")


@wrap_model_call
def log_request(request, handler):
    print("2. 发送模型请求")
    response = handler(request)
    print("3. 模型请求完成")
    return response


@after_model
def log_after(state, runtime) -> None:
    print("4. 模型节点结束后")


agent = create_agent(
    model=FakeMessagesListChatModel(responses=[AIMessage("你好！")]),
    middleware=[log_before, log_request, log_after],
)
result = agent.invoke({"messages": [HumanMessage("你好")]})
print(result["messages"][-1].text)

# 1. 进入模型节点前
# 2. 发送模型请求
# 3. 模型请求完成
# 4. 模型节点结束后
# 你好！
```

注册两个包装钩子 `[outer, inner]` 时，进入顺序是 `outer → inner → model`，返回时顺序反过来。

### 动态提示词

`@dynamic_prompt` 会在模型调用前计算系统指令。

```python
import os
from dataclasses import dataclass
from typing import Literal

from dotenv import load_dotenv
from langchain.agents import create_agent
from langchain.agents.middleware import ModelRequest, dynamic_prompt
from langchain.chat_models import init_chat_model
from langchain_core.messages import HumanMessage
from pydantic import SecretStr


@dataclass
class LessonContext:
    level: Literal["beginner", "experienced"]


@dynamic_prompt
def tutor_prompt(request: ModelRequest[LessonContext]) -> str:
    if request.runtime.context.level == "experienced":
        prompt = "先给出精确定义，再补一个简短的 Python 示例。"
    else:
        prompt = "用一个生活类比解释生成器。"
    print("本次系统指令", prompt)
    return prompt


load_dotenv(".env")
model = init_chat_model(
    "deepseek-flash",
    model_provider="deepseek",
    api_key=SecretStr(os.environ["DEEPSEEK_API_KEY"]),
    base_url=os.getenv("DEEPSEEK_BASE_URL"),
    timeout=30,
    max_retries=0,
    extra_body={"thinking": {"type": "disabled"}},
)

agent = create_agent(model=model, context_schema=LessonContext, middleware=[tutor_prompt])
result = agent.invoke(
    {"messages": [HumanMessage("什么是 Python 生成器？")]},
    context=LessonContext(level="beginner"),
)
print(result["messages"][-1].text)

# 示例输出
# 本次系统指令 用一个生活类比解释生成器。
# 生成器就像一台自动售货机，每次按一下，只给你一个商品。
```

#### 工作原理

`@dynamic_prompt` 把函数包装成一个 `wrap_model_call` 中间件。每次 Agent 要调用模型时，都会执行这几步。

1. 应用通过 `agent.invoke(..., context=LessonContext(level="beginner"))` 传入读者水平。`context_schema` 声明上下文的结构，中间件从 `request.runtime.context` 读取本次传入的值。
2. 框架调用被装饰的函数，把它返回的字符串封装成 `SystemMessage`。上例在 `beginner` 时生成「用一个生活类比解释生成器」。
3. 框架用 `request.override(system_message=...)` 替换本次模型请求的系统指令，再通过 `handler(request)` 继续调用模型。原来的用户问题仍作为 `HumanMessage` 发给模型。

这里改的是**当前模型请求的系统指令**。如果 Agent 执行工具后再次调用模型，中间件会再计算一次提示词。聊天历史中的消息按原来的角色保留。

### 工具错误

`wrap_tool_call` 可以为同一个 Agent 里的多个工具复用错误处理。下面只捕获业务代码主动抛出的 `ToolException`，转成保留原调用 ID 的错误消息。模型收到它后可以提示用户修改参数。

```python
import os
from collections.abc import Callable

from dotenv import load_dotenv
from langchain.agents import create_agent
from langchain.agents.middleware import wrap_tool_call
from langchain.chat_models import init_chat_model
from langchain.tools.tool_node import ToolCallRequest
from langchain_core.messages import HumanMessage, ToolMessage
from langchain_core.tools import ToolException, tool
from langgraph.types import Command
from pydantic import SecretStr


@tool(description="根据用户提供的 a 和 b 尝试计算除法。")
def divide(a: float, b: float) -> float:
    if b == 0:
        raise ToolException("除数不能为零，请修改 b。")
    return a / b


@wrap_tool_call
def handle_tool_error(
    request: ToolCallRequest,
    handler: Callable[[ToolCallRequest], ToolMessage | Command],
) -> ToolMessage | Command:
    try:
        return handler(request)
    except ToolException as error:
        call_id = request.tool_call["id"]
        if call_id is None:
            raise
        return ToolMessage(
            content=str(error),
            tool_call_id=call_id,
            name=request.tool_call["name"],
            status="error",
        )


load_dotenv(".env")
model = init_chat_model(
    "deepseek-flash",
    model_provider="deepseek",
    api_key=SecretStr(os.environ["DEEPSEEK_API_KEY"]),
    base_url=os.getenv("DEEPSEEK_BASE_URL"),
    timeout=30,
    max_retries=0,
    extra_body={"thinking": {"type": "disabled"}},
)

agent = create_agent(
    model=model,
    tools=[divide],
    middleware=[handle_tool_error],
    system_prompt="按原参数调用一次 divide。如果工具返回错误，请把原因告诉用户。",
)
result = agent.invoke({"messages": [HumanMessage("请用工具试算 12 除以 0。")]})
for message in result["messages"]:
    if isinstance(message, ToolMessage):
        print(message.status, message.text)
print(result["messages"][-1].text)

# 示例输出
# error 除数不能为零，请修改 b。
# 除数不能为零，请换一个非零数。
```

工具自己的参数类型和业务规则仍在工具定义里。这个中间件负责把明确可反馈的业务错误转换为工具消息。其他异常会继续向上传播。

### 历史摘要

`SummarizationMiddleware` 在模型节点前检查历史长度。下面故意把阈值设成三条消息，达到后把旧问答汇总成摘要，保留最后一条问题。

```python
from langchain.agents import create_agent
from langchain.agents.middleware import SummarizationMiddleware
from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
from langchain_core.messages import AIMessage, HumanMessage


summarizer = FakeMessagesListChatModel(responses=[AIMessage("用户名叫小王。")])
model = FakeMessagesListChatModel(responses=[AIMessage("你叫小王。")])
summary = SummarizationMiddleware(
    model=summarizer,
    trigger=("messages", 3),
    keep=("messages", 1),
)
agent = create_agent(model=model, middleware=[summary])
result = agent.invoke({"messages": [
    HumanMessage("我叫小王。"),
    AIMessage("你好，小王。"),
    HumanMessage("我叫什么名字？"),
]})

for message in result["messages"]:
    print(message.text)

# Here is a summary of the conversation to date:
#
# 用户名叫小王。
# 我叫什么名字？
# 你叫小王。
```

| 参数 | 含义 |
| --- | --- |
| `model` | 负责生成摘要的模型。这里用固定回复模拟，便于观察状态变化。 |
| `trigger` / `keep` | 触发阈值与保留窗口，可以按消息条数或 token 设置。切分历史时还会考虑工具请求和结果的配对。 |
| `summary_prompt` | 摘要模板，通过 `{messages}` 填入旧历史。可以指定保留用户目标、约束和待办事项。 |
| `token_counter` | 计算或估算消息的 token 数。 |

### 人工审批

`HumanInTheLoopMiddleware` 让 Agent 在指定工具执行前暂停。应用从 `result.interrupts` 读取待审批的工具名、参数和可选决定，再用 `Command(resume=...)` 继续同一个线程。checkpointer 会保存暂停点的状态，下面用 `InMemorySaver` 在一个进程内演示。

```python
import os

from dotenv import load_dotenv
from langchain.agents import create_agent
from langchain.agents.middleware import HumanInTheLoopMiddleware
from langchain.agents.middleware.human_in_the_loop import InterruptOnConfig
from langchain.chat_models import init_chat_model
from langchain_core.messages import HumanMessage
from langchain_core.runnables import RunnableConfig
from langchain_core.tools import tool
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.types import Command
from pydantic import SecretStr


reservations: list[str] = []


@tool(description="在本地预约列表中登记图书。", return_direct=True)
def reserve_book(title: str) -> str:
    reservations.append(title)
    return f"已预约《{title}》。"


load_dotenv(".env")
model = init_chat_model(
    "deepseek-flash",
    model_provider="deepseek",
    api_key=SecretStr(os.environ["DEEPSEEK_API_KEY"]),
    base_url=os.getenv("DEEPSEEK_BASE_URL"),
    timeout=30,
    max_retries=0,
    extra_body={"thinking": {"type": "disabled"}},
)

agent = create_agent(
    model=model,
    tools=[reserve_book],
    system_prompt="收到预约请求时调用 reserve_book。审批拒绝时说明原因并结束。",
    middleware=[HumanInTheLoopMiddleware(interrupt_on={
        reserve_book.name: InterruptOnConfig(allowed_decisions=["approve", "edit", "reject"]),
    })],
    checkpointer=InMemorySaver(),
)
config: RunnableConfig = {"configurable": {"thread_id": "book-review"}}
result = agent.invoke(
    {"messages": [HumanMessage("请预约《Python 入门》。")]},
    config=config,
    version="v2",
)

while result.interrupts:
    print("审批前的预约", reservations)
    replies = {}
    for interrupt in result.interrupts:
        request = interrupt.value
        decisions = []
        for action, review in zip(request["action_requests"], request["review_configs"], strict=True):
            print("待审批", action["name"], action["args"])
            allowed = review["allowed_decisions"]
            choice = input("请选择 " + "/".join(allowed) + " > ").strip()
            while choice not in allowed:
                choice = input("请重选 " + "/".join(allowed) + " > ").strip()

            if choice == "edit":
                title = input("新的书名 > ").strip()
                while not title:
                    title = input("书名不能为空，请重输 > ").strip()
                decisions.append({
                    "type": "edit",
                    "edited_action": {
                        "name": action["name"],
                        "args": {**action["args"], "title": title},
                    },
                })
            elif choice == "reject":
                reason = input("拒绝原因 > ").strip()
                decisions.append({"type": "reject", "message": reason or "本次预约未获批准。"})
            else:
                decisions.append({"type": "approve"})
        replies[interrupt.id] = {"decisions": decisions}

    result = agent.invoke(Command(resume=replies), config=config, version="v2")

print("审批后的预约", reservations)
print("最后的消息", result.value["messages"][-1].text)
```

输入 `edit` 并填写「算法练习册」时，审批前列表为空，恢复后列表是 `["算法练习册"]`。`approve` 按原参数执行。`reject` 把拒绝原因反馈给 Agent。一次暂停可能有多个请求，所以按原顺序提交决定，并用对应的 `interrupt.id` 回传。跨进程恢复时，使用共享的持久化 checkpointer 和原来的 `thread_id`。 [LangChain 人工审批](https://docs.langchain.com/oss/python/langchain/human-in-the-loop)

### 代办清单

`TodoListMiddleware` 通过模型包装钩子补充计划提示，并给 Agent 注册 `write_todos` 工具。模型根据任务和提示决定何时调用它。内置提示会引导模型在复杂多步任务、或用户明确要求列清单时使用。每次调用 `write_todos` 会替换状态里的整个 `todos` 列表。

```python
import os

from dotenv import load_dotenv
from langchain.agents import create_agent
from langchain.agents.middleware import TodoListMiddleware
from langchain.chat_models import init_chat_model
from langchain_core.messages import HumanMessage
from pydantic import SecretStr


load_dotenv(".env")
model = init_chat_model(
    "deepseek-flash",
    model_provider="deepseek",
    api_key=SecretStr(os.environ["DEEPSEEK_API_KEY"]),
    base_url=os.getenv("DEEPSEEK_BASE_URL"),
    timeout=30,
    max_retries=0,
    extra_body={"thinking": {"type": "disabled"}},
)

agent = create_agent(
    model=model,
    middleware=[TodoListMiddleware()],
    system_prompt="用户要求建学习计划时，用 write_todos 创建清单。建好后简短回复。",
)
result = agent.invoke({
    "messages": [HumanMessage("列出两项学习任务：练习工具调用、练习 Agent 审批。两项都还没开始。")],
})
for item in result.get("todos", []):
    print(item["status"], item["content"])

# 示例输出
# pending 练习工具调用
# pending 练习 Agent 审批
```

清单项可以是 `pending`、`in_progress` 或 `completed`。模型完成一个阶段后，可以再调用 `write_todos` 更新进度。摘要中间件处理的是旧对话长度，任务清单记录的是当前进度。

### 调用限额

下面用同一个 `thread_id` 向 Agent 提问两次。每次提问前后记录工具函数实际执行的次数，再通过 `scope` 切换限额作用域。

```python
import os

from dotenv import load_dotenv
from langchain.agents import create_agent
from langchain.agents.middleware import ToolCallLimitMiddleware
from langchain.chat_models import init_chat_model
from langchain_core.messages import HumanMessage
from langchain_core.runnables import RunnableConfig
from langchain_core.tools import tool
from langgraph.checkpoint.memory import InMemorySaver
from pydantic import SecretStr


executed: list[str] = []


@tool(description="查询指定图书的库存。", return_direct=True)
def check_stock(title: str) -> str:
    executed.append(title)
    return f"《{title}》有 3 本。"


load_dotenv(".env")
model = init_chat_model(
    "deepseek-flash",
    model_provider="deepseek",
    api_key=SecretStr(os.environ["DEEPSEEK_API_KEY"]),
    base_url=os.getenv("DEEPSEEK_BASE_URL"),
    timeout=30,
    max_retries=0,
    extra_body={"thinking": {"type": "disabled"}},
)

scope = "run"  # 改成 "thread" 可观察跨轮次累计。
if scope == "run":
    limit = ToolCallLimitMiddleware(tool_name=check_stock.name, run_limit=1)
else:
    limit = ToolCallLimitMiddleware(tool_name=check_stock.name, thread_limit=1)

agent = create_agent(
    model=model,
    tools=[check_stock],
    middleware=[limit],
    checkpointer=InMemorySaver(),
    system_prompt="每次收到库存查询时都请求调用一次 check_stock。遇到限额提示后解释原因并结束。",
)
config: RunnableConfig = {"configurable": {"thread_id": "stock-demo"}, "recursion_limit": 12}
for title in ["Python 入门", "算法练习册"]:
    before = len(executed)
    agent.invoke({"messages": [HumanMessage(f"请查《{title}》库存。")]}, config=config)
    print("这一轮实际执行次数", len(executed) - before)

# scope="run" 时，两轮分别执行 1、1 次。
# scope="thread" 时，同一线程的两轮分别执行 1、0 次。
```

| 设置 | 计数范围 |
| --- | --- |
| `run_limit=1` | 每次 `invoke()` 有自己的额度。同一线程下一轮重新计数。 |
| `thread_limit=1` | 使用 checkpointer 时，额度随同一 `thread_id` 的状态延续。 |
| `ModelCallLimitMiddleware(run_limit=1)` | 一轮最多调用模型一次。查完工具再让模型解释通常需要第二次调用。 |

工具限额默认使用 `exit_behavior="continue"`，超限的工具请求会收到错误反馈，Agent 可以继续作答。工具次数、模型次数和 `recursion_limit` 分别衡量不同的执行量。

### 重试与降级

前文用 Runnable 组合重试和备用模型。Agent 里可以用包装钩子实现同样的顺序。下面把 `ModelFallbackMiddleware` 放在外层，`ModelRetryMiddleware` 放在内层。每次走到模型节点，先按内层规则尝试，失败抛到外层后才切到备用模型。

```python
import os

from dotenv import load_dotenv
from langchain.agents import create_agent
from langchain.agents.middleware import ModelFallbackMiddleware, ModelRetryMiddleware
from langchain.chat_models import init_chat_model
from langchain_core.messages import HumanMessage
from openai import APITimeoutError, InternalServerError
from pydantic import SecretStr


load_dotenv(".env")
api_key = SecretStr(os.environ["DEEPSEEK_API_KEY"])
base_url = os.getenv("DEEPSEEK_BASE_URL")

primary = init_chat_model(
    "deepseek-flash",
    model_provider="deepseek",
    api_key=api_key,
    base_url=base_url,
    timeout=10,
    max_retries=0,
)
backup = init_chat_model(
    "deepseek-v4-pro",
    model_provider="deepseek",
    api_key=api_key,
    base_url=base_url,
    timeout=15,
    max_retries=0,
)

agent = create_agent(
    model=primary,
    middleware=[
        ModelFallbackMiddleware(backup),
        ModelRetryMiddleware(
            max_retries=1,
            retry_on=(APITimeoutError, InternalServerError),
            on_failure="error",
        ),
    ],
)
result = agent.invoke({"messages": [HumanMessage("用一句话解释什么是 Agent。")]})
answer = result["messages"][-1]
print("实际响应模型", answer.response_metadata.get("model_name"))
print(answer.text)
```

例如主模型连续两次超时，外层才切换到备用模型。备用请求也会经过内层重试，所以对配置的异常也有一次重试机会。`retry_on` 限制的是重试条件。外层 fallback 仍会处理到达它这一层的模型调用异常。`on_failure="error"` 让重试耗尽后的异常继续抛给外层。

### 清理工具上下文

`ContextEditingMiddleware` 可以压缩发给模型的旧工具结果。下面构造两条带调用 ID 的历史工具消息。超过 token 阈值时，只保留最近一条工具结果的全文，较早的结果在模型请求里被替换成占位文字。

```python
from langchain.agents import create_agent
from langchain.agents.middleware import ClearToolUsesEdit, ContextEditingMiddleware, wrap_model_call
from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage


@wrap_model_call
def show_tool_results(request, handler):
    for message in request.messages:
        if isinstance(message, ToolMessage):
            print("模型请求", message.tool_call_id, message.text)
    return handler(request)


old_text = "旧馆藏明细。" * 100
history = [
    HumanMessage("查一下昨天和今天的馆藏。"),
    AIMessage("", tool_calls=[{"name": "check_stock", "args": {"day": "昨天"}, "id": "old"}]),
    ToolMessage(old_text, tool_call_id="old", name="check_stock"),
    AIMessage("", tool_calls=[{"name": "check_stock", "args": {"day": "今天"}, "id": "recent"}]),
    ToolMessage("今天可借 2 本。", tool_call_id="recent", name="check_stock"),
    HumanMessage("用今天的数据回答。"),
]
model = FakeMessagesListChatModel(responses=[AIMessage("今天可借 2 本。")])
agent = create_agent(
    model=model,
    middleware=[
        ContextEditingMiddleware(edits=[
            ClearToolUsesEdit(trigger=50, keep=1, placeholder="[旧结果已省略]"),
        ]),
        show_tool_results,
    ],
)
result = agent.invoke({"messages": history})
for message in result["messages"]:
    if isinstance(message, ToolMessage) and message.tool_call_id == "old":
        print("状态中旧结果的字符数", len(message.text))

# 模型请求 old [旧结果已省略]
# 模型请求 recent 今天可借 2 本。
# 状态中旧结果的字符数 600
```

`trigger` 用来判断是否需要缩减输入。`keep=1` 保留最近一项工具结果。占位消息继续带原来的 `tool_call_id`，而 Agent 状态仍保存原文。

### 工具筛选与模拟

`LLMToolSelectorMiddleware` 先用模型筛选候选工具，再把选中的工具交给主模型。`LLMToolEmulator` 在执行阶段拦截指定工具，让模型生成一份模拟结果。下面切换 `mode`，用本地函数里的打印观察库存工具是否实际执行。

```python
import os

from dotenv import load_dotenv
from langchain.agents import create_agent
from langchain.agents.middleware import AgentMiddleware, LLMToolEmulator, LLMToolSelectorMiddleware
from langchain.chat_models import init_chat_model
from langchain_core.messages import HumanMessage, ToolMessage
from langchain_core.runnables import RunnableConfig
from langchain_core.tools import tool
from pydantic import SecretStr


@tool(description="查询图书可借数量。", return_direct=True)
def lookup_stock(title: str) -> str:
    print("执行本地库存函数")
    return f"《{title}》实际可借 2 本。"


@tool(description="查询图书馆开放时间。", return_direct=True)
def lookup_opening_hours() -> str:
    return "09:00 至 18:00。"


load_dotenv(".env")
model = init_chat_model(
    "deepseek-flash",
    model_provider="deepseek",
    api_key=SecretStr(os.environ["DEEPSEEK_API_KEY"]),
    base_url=os.getenv("DEEPSEEK_BASE_URL"),
    timeout=30,
    max_retries=0,
    extra_body={"thinking": {"type": "disabled"}},
)

mode = "selector"  # 改成 "emulator" 可观察模拟执行。
middleware: list[AgentMiddleware]
if mode == "selector":
    middleware = [LLMToolSelectorMiddleware(model=model, max_tools=1, max_retries=0)]
else:
    middleware = [LLMToolEmulator(model=model, tools=[lookup_stock.name])]

agent = create_agent(
    model=model,
    tools=[lookup_stock, lookup_opening_hours],
    middleware=middleware,
    system_prompt="收到问题时调用一次相应工具。",
)
config: RunnableConfig = {"recursion_limit": 12}
result = agent.invoke(
    {"messages": [HumanMessage("《Python 入门》还能借几本？")]},
    config=config,
)
for message in result["messages"]:
    if isinstance(message, ToolMessage):
        print("工具结果", message.text)
```

`selector` 模式中，如果选中了库存工具并由主模型调用，会打印「执行本地库存函数」。`emulator` 模式中，同一个工具请求会得到模拟文字，本地函数的打印也不会出现。两种模式都可能增加模型调用，模拟输出适合测试流程。 [LangChain 内置中间件](https://docs.langchain.com/oss/python/langchain/middleware/built-in)



## 七、记忆、状态

### 存储分工

| 数据 | 常用存储 | 怎么读 |
| --- | --- | --- |
| Agent 的运行状态 | LangGraph checkpointer | 按 `thread_id` 恢复，或按 `checkpoint_id` 查看旧状态。 |
| 前端展示的全部问答 | 应用的 `chat_messages` 表 | 按业务会话 ID 和消息序号分页。 |
| 以后跨会话用到的偏好和事实 | 应用业务表或 LangGraph Store | 按用户命名空间与键取值，或者相关性检索。 |

例如用户问了十轮，页面可以从业务聊天表展示完整问答，Agent 可以从检查点恢复「旧历史摘要 + 最近几轮」。用户换个会话后，想继续沿用「尽量简洁」的偏好，就按用户 ID 从 Store 读取。

### 短期记忆

在同一个 `thread_id` 上连续调用两次，checkpointer 会恢复上一轮的状态。下面用固定回复演示，观察两轮问答怎样合并到同一份消息列表里。

```python
from langchain.agents import create_agent
from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
from langchain_core.messages import AIMessage, HumanMessage
from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.memory import InMemorySaver

agent = create_agent(
    model=FakeMessagesListChatModel(
        responses=[AIMessage("记住了，小王。"), AIMessage("你叫小王。")],
    ),
    checkpointer=InMemorySaver(),
)
config: RunnableConfig = {"configurable": {"thread_id": "learn-01"}}

for text in ["我叫小王。", "我叫什么？"]:
    agent.invoke({"messages": [HumanMessage(text)]}, config=config)

snapshot = agent.get_state(config)
for message in snapshot.values["messages"]:
    print(message.type, message.text)

fresh: RunnableConfig = {"configurable": {"thread_id": "learn-02"}}
print("新线程状态", agent.get_state(fresh).values)
```

```text
human 我叫小王。
ai 记住了，小王。
human 我叫什么？
ai 你叫小王。
新线程状态 {}
```

应用第二次只传新问题。Agent 恢复已有消息后，用消息合并规则把新消息追加到列表。用 `get_state(config)` 看当前快照，用 `get_state_history(config)` 看历次快照。`InMemorySaver` 把状态保存在当前进程的内存里。

### 裁剪与摘要

| 做法 | 本轮模型收到什么 | 后续快照保存什么 |
| --- | --- | --- |
| `trim_messages` 后用 `request.override` | 按本次预算选出来的近期消息。 | 原有历史与本轮新消息。 |
| `SummarizationMiddleware` | 摘要和近期消息。 | 摘要、近期消息和之后新增的消息，从该快照继续运行。 |

下面给两个 Agent 传入相同的三条历史消息，分别打印模型输入和检查点。模型与摘要模型都使用固定回复。

```python
from langchain.agents import create_agent
from langchain.agents.middleware import SummarizationMiddleware, wrap_model_call
from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
from langchain_core.messages import AIMessage, HumanMessage, trim_messages
from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.memory import InMemorySaver


@wrap_model_call
def trim_request(request, handler):
    # token_counter=len 按消息条数计数。这里仅把最后一条消息发给模型。
    latest = trim_messages(request.messages, max_tokens=1, token_counter=len, strategy="last")
    return handler(request.override(messages=latest))


@wrap_model_call
def show_input(request, handler):
    print("模型收到的消息数", len(request.messages))
    return handler(request)


summarizer = FakeMessagesListChatModel(responses=[AIMessage("用户名叫小王。")])
summarize = SummarizationMiddleware(
    model=summarizer,
    trigger=("messages", 3),
    keep=("messages", 1),
)

for label, middleware in [("请求裁剪", trim_request), ("历史摘要", summarize)]:
    model = FakeMessagesListChatModel(responses=[AIMessage("这是固定的模拟回复。")])
    agent = create_agent(
        model=model,
        checkpointer=InMemorySaver(),
        middleware=[middleware, show_input],
    )
    config: RunnableConfig = {"configurable": {"thread_id": "memory-demo"}}
    agent.invoke({"messages": [
        HumanMessage("我叫小王。"),
        AIMessage("你好，小王。"),
        HumanMessage("我叫什么？"),
    ]}, config=config)

    saved = agent.get_state(config).values["messages"]
    print(label, "快照消息数", len(saved))
    print("快照第一条", repr(saved[0].text))

# 模型收到的消息数 1
# 请求裁剪 快照消息数 4
# 快照第一条 '我叫小王。'
# 模型收到的消息数 2
# 历史摘要 快照消息数 3
# 快照第一条 'Here is a summary of the conversation to date:\n\n用户名叫小王。'
```

裁剪示例只改了当前模型请求，运行完成后快照里还有三条原始消息和一条新回复。摘要示例把旧问答替换成摘要，最新快照里留下摘要、最后一条问题和新回复。在这里，摘要以带 `lc_source="summarization"` 的 `HumanMessage` 保存。

### MySQL 持久化

先创建目标数据库，把 MySQL 连接串加入 `.env` 文件。`PyMySQLSaver` 由 `langgraph-checkpoint-mysql[pymysql]` 提供。调用 `saver.setup()` 会在该数据库创建或迁移检查点表。

```dotenv
MEMORY_MYSQL_DSN=mysql://user:password@127.0.0.1:3306/langchain_memory
```

```python
import os
from uuid import uuid4

from dotenv import load_dotenv
from langchain.agents import create_agent
from langchain.agents.middleware import SummarizationMiddleware
from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
from langchain_core.messages import AIMessage, HumanMessage
from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.mysql.pymysql import PyMySQLSaver


load_dotenv(".env")
dsn = os.environ["MEMORY_MYSQL_DSN"]
thread_id = f"learn-{uuid4().hex}"
config: RunnableConfig = {"configurable": {"thread_id": thread_id}}
model = FakeMessagesListChatModel(
    responses=[AIMessage("记住了，小王。"), AIMessage("你叫小王。")],
)
summary = SummarizationMiddleware(
    model=FakeMessagesListChatModel(responses=[AIMessage("用户名叫小王。")]),
    trigger=("messages", 3),
    keep=("messages", 1),
)

with PyMySQLSaver.from_conn_string(dsn) as saver:
    saver.setup()
    agent = create_agent(model=model, checkpointer=saver, middleware=[summary])
    for text in ["我叫小王。", "我叫什么？"]:
        agent.invoke({"messages": [HumanMessage(text)]}, config=config)

# 重新连接 MySQL，用同一个 thread_id 恢复。
with PyMySQLSaver.from_conn_string(dsn) as saver:
    reopened = create_agent(model=model, checkpointer=saver, middleware=[summary])
    current = reopened.get_state(config)

    print("线程 ID", thread_id)
    for message in current.values["messages"]:
        print(message.type, repr(message.text))

    print("历史快照")
    snapshots = list(reopened.get_state_history(config))
    for index, snapshot in enumerate(reversed(snapshots), start=1):
        checkpoint_id = snapshot.config["configurable"]["checkpoint_id"]
        print(f"C{index}", checkpoint_id, "消息数", len(snapshot.values.get("messages", [])))

# 当前状态的示例输出
# human 'Here is a summary of the conversation to date:\n\n用户名叫小王。'
# human '我叫什么？'
# ai '你叫小王。'
```

第一次连接写入两轮对话，第二轮触发摘要。重新连接后，使用相同的 `thread_id` 读回当前状态和旧快照。`get_state_history()` 先返回最新的快照，示例倒过来打印，方便按时间对应下面的 C1 到 C8。查询 SQL 时使用打印出来的线程 ID。

### 检查点表

下表以 `langgraph-checkpoint-mysql 3.0.0` 的表结构为例。`setup()` 创建或迁移检查点表。

| 表名 | 主要字段与职责 |
| --- | --- |
| `checkpoints` | `checkpoint_id` 标识状态快照，`parent_checkpoint_id` 指向产生它的上一份快照。`checkpoint.channel_versions` 记录各字段版本，简单的标量值可以放进 `checkpoint.channel_values`。 |
| `checkpoint_blobs` | 按 `channel` 和 `version` 保存序列化的字段值。`channel="messages"` 的一个版本保存当时完整的消息列表，示例里用 MessagePack 编码。 |
| `checkpoint_writes` | 保存基于某份快照执行的任务写入。`checkpoint_id`、`task_id`、`idx` 定位一次写入，`channel`、`type` 和 `blob` 描述写入的字段、编码和值。 |
| `checkpoint_migrations` | `v` 记录已执行的表结构迁移编号。`setup()` 根据当前最大编号选择后续 SQL。 |

三张状态表都用 `thread_id` 和检查点的命名空间关联。读取快照时，先从 `checkpoints.checkpoint.channel_versions` 找到 `messages` 的版本，再按 `channel=messages` 和该版本找到 blob。多个快照可以引用同一版本，例如下面的 C2 和 C3。

### 摘要时间线

这是上面 MySQL 示例生成的两轮对话，表里的 C1 到 C8 对应示例打印的快照顺序。U1 是「我叫小王」，A1 是「记住了，小王」，U2 是「我叫什么」，A2 是「你叫小王」。达到三条消息时触发摘要，保留最新一条，S 代表摘要「用户名叫小王」。

| 步骤 | `checkpoint_writes` 写入 | `checkpoint_blobs` 新增内容 | `checkpoints` 结果 |
| --- | --- | --- | --- |
| 收到 U1 | — | 起始输入 `{messages: [U1]}` | C1，父快照为空 |
| 合并 U1 | 起始节点基于 C1 提交 `[U1]` | M1 = `[U1]` | C2 指向 M1，父快照 C1 |
| 检查摘要阈值 | 基于 C2 调度主模型 | 继续使用 M1 | C3 指向 M1，父快照 C2 |
| 模型回复 A1 | 模型基于 C3 提交 `[A1]` | M2 = `[U1, A1]` | C4 指向 M2，父快照 C3 |
| 收到 U2 | — | 起始输入 `{messages: [U2]}` | C5 继续引用 M2，父快照 C4 |
| 合并 U2 | 起始节点基于 C5 提交 `[U2]` | M3 = `[U1, A1, U2]` | C6 指向 M3，父快照 C5 |
| 生成摘要 | 中间件基于 C6 提交清除指令、S 和 U2 | M4 = `[S, U2]` | C7 指向 M4，父快照 C6 |
| 模型回复 A2 | 模型基于 C7 提交 `[A2]` | M5 = `[S, U2, A2]` | C8 指向 M5，父快照 C7 |

「合并 U1」指消息 reducer 把 U1 加入 `state["messages"]`。收到输入时，U1 先保存在 `__start__` channel。起始节点提交消息后，新快照 C2 才能通过 M1 读到消息列表。摘要后仍可以沿父快照回到 C6，读取 M3 中的原始对话。

#### 摘要前后的表字段

下面把实际编号缩写为 C6、C7 和 M3、M4，省略与这次状态变更无关的字段。真实行中的 `blob` 为序列化数据。

| 表 | 选取的字段和值 |
| --- | --- |
| `checkpoints` | `checkpoint_id=C6, parent_checkpoint_id=C5, checkpoint.channel_versions.messages=M3` |
| `checkpoint_blobs` | `channel=messages, version=M3, type=msgpack, blob=编码后的 [U1, A1, U2]` |
| `checkpoint_writes` | `checkpoint_id=C6, task_id=本次摘要节点任务 ID, channel=messages`。写入值包含清除指令及新列表的消息。 |
| `checkpoints` | `checkpoint_id=C7, parent_checkpoint_id=C6, checkpoint.channel_versions.messages=M4` |
| `checkpoint_blobs` | `channel=messages, version=M4, type=msgpack, blob=编码后的 [S, U2]` |

C6 对应完整的三条消息，C7 对应摘要和最新问题。C6 下的 `checkpoint_writes` 记录的是节点从 C6 出发执行后提交的更新。更新经过消息合并规则后，C7 才引用完整的新列表。只要旧快照和对应 blob 还在，就可以读取摘要前的状态。摘要控制的是当前上下文长度。

### SQL 查询

把下面的线程 ID 替换成示例输出的实际值，在同一个数据库执行。结果按时间顺序显示每个快照、父快照和 `messages` 对应的 blob。C2 和 C3 的消息版本相同，C6 和 C7 的消息版本不同。

```sql
SELECT c.checkpoint_id, c.parent_checkpoint_id, b.version, b.type,
       OCTET_LENGTH(b.`blob`) AS message_bytes
FROM checkpoints AS c
LEFT JOIN checkpoint_blobs AS b
  ON b.thread_id = c.thread_id
 AND b.checkpoint_ns_hash = c.checkpoint_ns_hash
 AND b.channel = 'messages'
 AND b.version = c.checkpoint->>'$.channel_versions.messages'
WHERE c.thread_id = '替换成示例打印的线程 ID'
  AND c.checkpoint_ns = ''
ORDER BY c.checkpoint_id;
```

要看摘要节点提交了什么，用示例打印的 C6 的实际 `checkpoint_id` 查该节点保存的任务写入。下面只列消息 channel。

```sql
SELECT w.task_id, w.idx, w.channel, w.type, OCTET_LENGTH(w.`blob`) AS bytes
FROM checkpoint_writes AS w
WHERE w.thread_id = '替换成示例打印的线程 ID'
  AND w.checkpoint_ns = ''
  AND w.checkpoint_id = '替换成示例打印的 C6 ID'
  AND w.channel = 'messages'
ORDER BY w.task_id, w.idx;
```

需要看消息正文时，可以从 `get_state_history(config)` 取得目标快照的 `snapshot.config`，再用 `agent.get_state(snapshot.config).values["messages"]` 读取解码后的完整列表。

### 表结构迁移

`setup()` 会读取已执行的最大迁移编号，并按顺序运行包内更新的迁移 SQL。SQL 执行成功后，相应编号才写入 `checkpoint_migrations`。

```sql
SELECT MAX(v) AS current_version FROM checkpoint_migrations;
```

例如当前是 `v=21`，将来的包新增第 22、23 号迁移时，下一次 `setup()` 会按顺序执行这两条。旧行是否发生变化取决于 SQL。新增索引会把已有记录纳入索引。消息正文是否需要转换，则由具体的数据迁移决定。

### 长期记忆

用户说「以后回答尽量简洁」时，应用可以把稳定偏好写入 Store。下面模拟一次偏好设置和一次全新的学习会话。两个会话用不同 `thread_id`，通过同一个 `user_id` 访问同一份偏好。

```python
from dataclasses import dataclass

from langchain.agents import create_agent
from langchain.agents.middleware import ModelRequest, dynamic_prompt
from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
from langchain_core.messages import AIMessage, HumanMessage
from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.store.memory import InMemoryStore


@dataclass
class LearnerContext:
    user_id: str


@dynamic_prompt
def load_answer_style(request: ModelRequest[LearnerContext]) -> str:
    store = request.runtime.store
    if store is None:
        raise RuntimeError("创建 Agent 时需要传入 store。")
    namespace = (request.runtime.context.user_id, "preferences")
    item = store.get(namespace, "answer_style")
    style = item.value["style"] if item is not None else "默认"
    print("本次读取的回答风格", style)
    return f"你是学习助手。回答风格为{style}。"


store = InMemoryStore()
agent = create_agent(
    model=FakeMessagesListChatModel(responses=[
        AIMessage("好的，我会记住。"),
        AIMessage("生成器按需产出值。"),
    ]),
    checkpointer=InMemorySaver(),
    store=store,
    context_schema=LearnerContext,
    middleware=[load_answer_style],
)
context = LearnerContext(user_id="learner-01")
preferences: RunnableConfig = {"configurable": {"thread_id": "preferences"}}
study: RunnableConfig = {"configurable": {"thread_id": "study"}}

agent.invoke(
    {"messages": [HumanMessage("以后回答尽量简洁。")]},
    config=preferences,
    context=context,
)
# 应用已确认用户要保存这个偏好，显式写入 Store。
store.put((context.user_id, "preferences"), "answer_style", {"style": "简洁"})

result = agent.invoke(
    {"messages": [HumanMessage("什么是生成器？")]},
    config=study,
    context=context,
)
print("学习线程消息数", len(result["messages"]))
print(result["messages"][-1].text)
```

偏好放在 `(user_id, "preferences")` 命名空间下，用固定键 `answer_style` 更新。新的学习线程只有自己的问题和回复，动态提示词通过共享 Store 取到「简洁」。示例在应用层调用 `store.put()`。如果由工具负责保存，也可以通过 `ToolRuntime.store` 写入。进程重启后仍要保留偏好时，可以接入持久化 Store 或业务库。

### 语义检索

已知键用 `get(namespace, key)`。从一组笔记里按主题找资料时，则在 Store 上配置 embedding 索引，调用 `search(namespace, query="迭代器", limit=2)`。

```python
from langgraph.store.memory import InMemoryStore

def embed_topics(texts: list[str]) -> list[list[float]]:
    return [
        [float("迭代器" in text or "生成器" in text), float("数据库" in text)]
        for text in texts
    ]

notes = InMemoryStore(index={"dims": 2, "embed": embed_topics, "fields": ["text"]})
namespace = ("learner-01", "notes")
notes.put(namespace, "python", {"text": "生成器每次产出一个值。"})
notes.put(namespace, "database", {"text": "数据库使用 SQL 查询。"})
for item in notes.search(namespace, query="迭代器", limit=2):
    print(item.key, item.score, item.value["text"])
```

上面的向量函数给「迭代器」和「生成器」相同的二维向量方向，数据库笔记在另一方向，因此「生成器每次产出一个值」排在数据库笔记前面。这里 `limit=2` 也返回了得分为 0 的候选。应用可以根据实际场景筛选分数。这里的向量是为展示排序而手写的。实际应用的语义索引需要选择文本字段、匹配维度，并用同一个 embedding 配置做写入和查询。



## 八、RAG、向量检索与文档解析

### 入库与问答

RAG 是先查资料，再让模型结合查到的内容回答。入库可以提前完成，问答时复用已经建好的索引。

```text
入库  文件 → 解析 → 切分 → 向量化 → 写入索引
问答  问题 → 检索 → 拿到片段及出处 → 交给模型回答
```

LangChain 用 `Document` 表示一段资料。`page_content` 放正文，`metadata` 放文件名、章节或页码。后面要定位引用，入库时就需要把这些出处一起保留下来。

### 文件加载

| 格式 | 基础加载能得到什么 | 还需要额外解析的内容 |
| --- | --- | --- |
| DOCX | 按 Word 正文顺序读取段落和表格。 | 标题层级、合并单元格、表头与行列关系。 |
| PPTX | 按幻灯片读取文本框和表格。 | 嵌套图形、流程图、图片中的信息。 |
| PDF | 按页读取文字层。 | 扫描页 OCR、双栏阅读顺序和跨页表格。 |

把要读取的 `.docx`、`.pptx` 或文字型 `.pdf` 放到运行目录。下面按文件类型提取正文，并保留来源和位置。依赖分别是 `python-docx`、`python-pptx` 和 `pypdf`。

```python
from collections.abc import Iterator
from pathlib import Path

from docx import Document as WordDocument
from docx.table import Table
from docx.text.paragraph import Paragraph
from langchain_core.documents import Document
from pptx import Presentation
from pptx.shapes.autoshape import Shape
from pptx.shapes.graphfrm import GraphicFrame
from pypdf import PdfReader


def load_docx(path: Path) -> Iterator[Document]:
    for index, block in enumerate(WordDocument(str(path)).iter_inner_content(), start=1):
        if isinstance(block, Paragraph):
            text = block.text.strip()
            kind = "paragraph"
        elif isinstance(block, Table):
            text = "\n".join(" | ".join(cell.text for cell in row.cells) for row in block.rows)
            kind = "table"
        else:
            continue

        if text.strip(" |\n"):
            yield Document(
                page_content=text,
                metadata={"source": path.name, "block": index, "kind": kind},
            )


def load_pptx(path: Path) -> Iterator[Document]:
    for index, slide in enumerate(Presentation(str(path)).slides, start=1):
        parts = []
        for shape in slide.shapes:
            if isinstance(shape, Shape) and shape.has_text_frame:
                parts.append(shape.text_frame.text)
            elif isinstance(shape, GraphicFrame) and shape.has_table:
                parts.extend(" | ".join(cell.text for cell in row.cells) for row in shape.table.rows)
        text = "\n".join(part.strip() for part in parts if part.strip())
        if text:
            yield Document(page_content=text, metadata={"source": path.name, "slide": index})


def load_pdf(path: Path) -> Iterator[Document]:
    for index, page in enumerate(PdfReader(path).pages, start=1):
        text = page.extract_text().strip()
        if text:
            yield Document(page_content=text, metadata={"source": path.name, "page": index})


loaders = {".docx": load_docx, ".pptx": load_pptx, ".pdf": load_pdf}
for path in sorted(Path(".").iterdir()):
    loader = loaders.get(path.suffix.lower())
    if path.is_file() and loader is not None and not path.name.startswith("~$"):
        for doc in loader(path):
            print(doc.metadata, doc.page_content[:80])
```

比如从 PDF 第 2 页提取出的正文会带 `{"source": "设备借用.pdf", "page": 2}`。这段代码把表格按行转成可读文本。遇到需要识别表头、合并关系或页面坐标的文档，可以用后面的结构化解析方式。

### 文档切分

先按标题划分章节，再在每个章节里给过长的正文设长度上限。这样短章可以保持完整，长章拆出的块仍带原章节名。

```python
from langchain_text_splitters import MarkdownHeaderTextSplitter, RecursiveCharacterTextSplitter

source = """## 作业补交
每周练习允许补交一次，作业补交截止到下一周周三 20:00。
补交作业时，请使用学习平台上的补交流程，并注明原作业编号。
## 设备借用
投影遥控器需要在当天 17:30 前归还。"""

headers = MarkdownHeaderTextSplitter(headers_to_split_on=[("##", "section")])
sections = headers.split_text(source)
for section in sections:
    section.metadata["source"] = "学习手册.md"

splitter = RecursiveCharacterTextSplitter(
    chunk_size=40,
    chunk_overlap=5,
    separators=["\n\n", "\n", "。", "，", ""],
    keep_separator="end",
)
chunks = splitter.split_documents(sections)
for chunk in chunks:
    print(chunk.metadata["section"], chunk.page_content)
```

```text
作业补交 每周练习允许补交一次，作业补交截止到下一周周三 20:00。
作业补交 补交作业时，请使用学习平台上的补交流程，并注明原作业编号。
设备借用 投影遥控器需要在当天 17:30 前归还。
```

这里的 `chunk_size` 按字符计，`chunk_overlap` 给相邻块保留重复内容的空间，实际边界取决于分隔符。`split_documents()` 会保留来源元数据。表格要保留表头和对应行，适合先按文档结构解析再切分。

### 向量入库

索引时将文档正文转成向量，查询时用同一个 embedding 把问题转成向量。下面用两个主题维度演示这一步，并用 Chroma 写入磁盘、重新打开集合、按栏目过滤。

```python
from tempfile import TemporaryDirectory

from langchain_chroma import Chroma
from langchain_core.documents import Document
from langchain_core.embeddings import Embeddings


class TopicEmbeddings(Embeddings):
    """用两个主题的词汇重合演示向量检索。"""

    def embed_query(self, text: str) -> list[float]:
        return [
            float("作业" in text),
            float("设备" in text or "遥控器" in text),
        ]

    def embed_documents(self, texts: list[str]) -> list[list[float]]:
        return [self.embed_query(text) for text in texts]


docs = [
    Document(page_content="作业补交截止到下一周周三 20:00。", metadata={"section": "作业补交"}),
    Document(page_content="投影遥控器当天 17:30 前归还。", metadata={"section": "设备借用"}),
]
embedding = TopicEmbeddings()

with TemporaryDirectory() as index_dir:
    Chroma.from_documents(
        documents=docs,
        embedding=embedding,
        ids=["homework-01", "equipment-01"],
        collection_name="study-handbook",
        persist_directory=index_dir,
    )
    store = Chroma(
        collection_name="study-handbook",
        embedding_function=embedding,
        persist_directory=index_dir,
    )
    matches = store.similarity_search_with_score(
        "投影遥控器几点归还？",
        k=1,
        filter={"section": "设备借用"},
    )
    for doc, distance in matches:
        print(doc.id, distance, doc.page_content)

# equipment-01 0.0 投影遥控器当天 17:30 前归还。
```

`persist_directory` 指向索引目录。上面用临时目录演示写入和重开，长期保存时换成固定目录和固定集合名。Chroma 的这个接口返回距离，例子里同一主题的两个向量相同，距离为零。实际应用可以换成语义 embedding，并用真实问题检查候选的相关性。`k` 控制召回数量，过滤字段控制搜索范围。

### Docling 结构

Docling 将文档转成 `DoclingDocument`。`body.children` 按解析出的阅读顺序引用正文元素。元素内容单独保存在 `texts`、`tables` 等列表中。表格有单元格与行列信息，`prov` 记录页码和可用的页面位置。下面是一个简化的结构片段。

```json
{
  "body": {
    "children": [
      {"$ref": "#/texts/0"},
      {"$ref": "#/tables/0"}
    ]
  },
  "texts": [
    {"self_ref": "#/texts/0", "label": "section_header", "text": "设备借用"}
  ],
  "tables": [
    {
      "self_ref": "#/tables/0",
      "prov": [{"page_no": 2}],
      "data": {
        "num_rows": 3,
        "num_cols": 2,
        "table_cells": [
          {"start_row_offset_idx": 0, "start_col_offset_idx": 0, "text": "设备"}
        ]
      }
    }
  ]
}
```

这里 `#/tables/0` 指到本份文档的第一个表格。向量命中某个块后，可以用它的元素引用回到整张表，按行列提取相关内容。

### 结构化切块

`HybridChunker` 先使用文档的元素和标题结构，再按 tokenizer 的预算拆分过长的块。标题和图注相同的相邻短块可以合并。表格跨多个块时可以重复表头，避免单独一行失去列名。

下面需要 `docling` 和一份本地 PDF，首次运行可能会下载解析模型和 tokenizer。例子只解析一次，将同一个 `DoclingDocument` 用于导出结构和切块。

```python
from itertools import islice
from pathlib import Path

from docling.chunking import HybridChunker
from docling.document_converter import DocumentConverter

path = Path("设备借用.pdf")
structured = DocumentConverter().convert(path).document
original = structured.export_to_dict()
print("结构化表格数", len(original["tables"]))

chunker = HybridChunker()
for chunk in islice(chunker.chunk(dl_doc=structured), 3):
    print("用于检索的文本", chunker.contextualize(chunk))
    print("关联元素", [item.self_ref for item in chunk.meta.doc_items])
```

`contextualize(chunk)` 将标题等上下文加入块文本。`chunk.meta.doc_items` 保留这个块来自哪些元素。只需要 LangChain `Document` 时，可以用 `langchain-docling` 提供的 `DoclingLoader`。

| DoclingLoader 模式 | 下游结果 |
| --- | --- |
| `DOC_CHUNKS` | 每块一个 `Document`。默认用 `HybridChunker`，`page_content` 已包含上下文，可直接向量化。 |
| `MARKDOWN` | 每个输入文件生成一个 Markdown `Document`，可再用标题或长度切分。 |

`DOC_CHUNKS` 的原始元素引用可以从 `document.metadata["dl_meta"]["doc_items"]` 的各个 `self_ref` 读取。一个块可能对应多个元素，保存引用时应保留所需的全部引用。

### 回查原文

向量索引里放可检索的块文本和定位字段。完整 Docling JSON 可以按带版本的 `doc_id` 单独保存。例如搜到「投影遥控器 17:30 前归还」这一行后，想同时对比其他设备，可以按块的 `item_ref` 取回整张表。

下面手工构造一个简化的 Docling JSON 和一个模拟的命中块。换成实际应用时，`originals` 可以是应用的文档存储，`hit` 是向量检索返回的块。

```python
from langchain_core.documents import Document

rows = [
    ["设备", "归还时间"],
    ["投影遥控器", "当天 17:30 前"],
    ["扩音器", "当天 18:00 前"],
]
table_cells = [
    {"start_row_offset_idx": row, "start_col_offset_idx": col, "text": text}
    for row, cells in enumerate(rows)
    for col, text in enumerate(cells)
]
originals = {
    "equipment-v1": {
        "tables": [{
            "self_ref": "#/tables/0",
            "prov": [{"page_no": 2}],
            "data": {"num_rows": 3, "num_cols": 2, "table_cells": table_cells},
        }],
    },
}
hit = Document(
    id="equipment-return-01",
    page_content="设备借用 > 归还时间\n投影遥控器 | 当天 17:30 前",
    metadata={
        "doc_id": "equipment-v1",
        "source": "设备借用.pdf",
        "item_ref": "#/tables/0",
    },
)

group, item_index = hit.metadata["item_ref"].removeprefix("#/").split("/")
table = originals[hit.metadata["doc_id"]][group][int(item_index)]
data = table["data"]

# 示例表没有合并单元格，按行列索引恢复出二维表。
grid = [[""] * data["num_cols"] for _ in range(data["num_rows"])]
for cell in data["table_cells"]:
    grid[cell["start_row_offset_idx"]][cell["start_col_offset_idx"]] = cell["text"]

print("页码", table["prov"][0]["page_no"])
for row in grid:
    print(" | ".join(row))

# 页码 2
# 设备 | 归还时间
# 投影遥控器 | 当天 17:30 前
# 扩音器 | 当天 18:00 前
```

`item_ref` 是应用字段，这里只记录一个引用。回查由应用决定，可以取原表、同章节的相邻块或更多相关行。重新解析文件时元素的编号可能变化，索引中的引用应与保留的 Docling JSON 来自同一次解析。

### 两步 RAG

两步 RAG 的检索顺序由程序确定。下面的完整例子自带两段资料，先检索，再把命中的正文和编号一起交给 DeepSeek。准备好 `.env` 后，可以单独运行。

```python
import os

from dotenv import load_dotenv
from langchain.chat_models import init_chat_model
from langchain_chroma import Chroma
from langchain_core.documents import Document
from langchain_core.embeddings import Embeddings
from langchain_core.prompts import ChatPromptTemplate
from pydantic import SecretStr


class TopicEmbeddings(Embeddings):
    """用两个主题的词汇重合演示向量检索。"""

    def embed_query(self, text: str) -> list[float]:
        return [
            float("作业" in text),
            float("设备" in text or "遥控器" in text),
        ]

    def embed_documents(self, texts: list[str]) -> list[list[float]]:
        return [self.embed_query(text) for text in texts]


documents = [
    Document(
        page_content="每周练习可以补交一次，作业补交截止到下一周周三 20:00。",
        metadata={"source": "学习手册.md", "section": "作业补交"},
    ),
    Document(
        page_content="投影遥控器需要在当天 17:30 前归还。",
        metadata={"source": "学习手册.md", "section": "设备借用"},
    ),
]
store = Chroma.from_documents(documents, embedding=TopicEmbeddings())
retriever = store.as_retriever(search_kwargs={"k": 1})
question = "作业补交截止时间是什么时候？"

hits = retriever.invoke(question)
context = "\n\n".join(
    f"[{i}] {doc.metadata['source']} / {doc.metadata['section']}\n{doc.page_content}"
    for i, doc in enumerate(hits, start=1)
)
print("这次检索命中的资料")
print(context)

prompt = ChatPromptTemplate.from_messages([
    ("system", "只依据资料回答问题，引用对应的编号。资料没有说明时，回答无法从资料确定。"),
    ("human", "问题：{question}\n\n资料：\n{context}"),
])

load_dotenv(".env")
model = init_chat_model(
    "deepseek-flash",
    model_provider="deepseek",
    api_key=SecretStr(os.environ["DEEPSEEK_API_KEY"]),
    base_url=os.getenv("DEEPSEEK_BASE_URL"),
    timeout=30,
    max_retries=0,
    extra_body={"thinking": {"type": "disabled"}},
)

answer = (prompt | model).invoke({"question": question, "context": context})
print("回答", answer.text)
```

```text
这次检索命中的资料
[1] 学习手册.md / 作业补交
每周练习可以补交一次，作业补交截止到下一周周三 20:00。
回答 作业补交截止到下一周周三 20:00。[1]
```

排查效果时先看打印的片段是否足以回答问题，再核对回答有没有正确引用。向量库返回候选意味着找到了距离较近的块。应用仍需判断片段有没有真正覆盖问题。

### Agent RAG

给 Agent 提供检索工具后，由模型决定先查什么、接下来用什么词补查。这个练习里，用户只知道项目名称。模型先查目录得到 `UAT-3`，再拿这个环境编号查资料。第二次查询的输入来自第一次的结果。

```python
import os

from dotenv import load_dotenv
from langchain.agents import create_agent
from langchain.chat_models import init_chat_model
from langchain_core.documents import Document
from langchain_core.embeddings import Embeddings
from langchain_core.messages import HumanMessage
from langchain_core.runnables import RunnableConfig
from langchain_core.tools import tool
from langchain_core.vectorstores import InMemoryVectorStore
from pydantic import SecretStr


class CatalogEmbeddings(Embeddings):
    def embed_query(self, text: str) -> list[float]:
        text = text.casefold()
        return [float(term in text) for term in ("alpha", "beta", "uat-3", "uat-5")]

    def embed_documents(self, texts: list[str]) -> list[list[float]]:
        return [self.embed_query(text) for text in texts]


docs = [
    Document(
        page_content="项目 Alpha 的测试环境是 UAT-3。",
        metadata={"kind": "project", "source": "项目目录 PX-01"},
    ),
    Document(
        page_content="项目 Beta 的测试环境是 UAT-5。",
        metadata={"kind": "project", "source": "项目目录 PX-02"},
    ),
    Document(
        page_content="UAT-3 在周六、周日访问前需要审批。",
        metadata={"kind": "policy", "source": "环境规则 AC-03"},
    ),
    Document(
        page_content="UAT-5 周末也按工作日规则访问。",
        metadata={"kind": "policy", "source": "环境规则 AC-05"},
    ),
]
store = InMemoryVectorStore.from_documents(docs, embedding=CatalogEmbeddings())


def search(query: str, kind: str) -> str:
    matches = store.similarity_search(
        query,
        k=1,
        filter=lambda doc: doc.metadata["kind"] == kind,
    )
    return "\n".join(f"[{doc.metadata['source']}] {doc.page_content}" for doc in matches)


@tool(description="根据项目名称检索项目目录，找到对应的测试环境编号。")
def search_project(project_name: str) -> str:
    result = search(project_name, "project")
    print("查询项目", project_name, "→", result)
    return result


@tool(description="使用已查到的测试环境编号检索访问规则。")
def search_policy(environment: str) -> str:
    result = search(environment, "policy")
    print("查询规则", environment, "→", result)
    return result


load_dotenv(".env")
model = init_chat_model(
    "deepseek-flash",
    model_provider="deepseek",
    api_key=SecretStr(os.environ["DEEPSEEK_API_KEY"]),
    base_url=os.getenv("DEEPSEEK_BASE_URL"),
    timeout=30,
    max_retries=0,
    extra_body={"thinking": {"type": "disabled"}},
)

agent = create_agent(
    model=model,
    tools=[search_project, search_policy],
    system_prompt=(
        "根据查到的资料回答并引用来源。"
        "只知道项目名称时，先查目录拿到环境编号。"
        "如果问题还涉及访问限制，再用环境编号查规则。"
    ),
)
config: RunnableConfig = {"recursion_limit": 12}
result = agent.invoke(
    {"messages": [HumanMessage("项目 Alpha 周六能访问测试环境吗？")]},
    config=config,
)
print("回答", result["messages"][-1].text)
```

```text
查询项目 Alpha → [项目目录 PX-01] 项目 Alpha 的测试环境是 UAT-3。
查询规则 UAT-3 → [环境规则 AC-03] UAT-3 在周六、周日访问前需要审批。
回答 项目 Alpha 的测试环境是 UAT-3，周六需先获审批才能访问。[项目目录 PX-01][环境规则 AC-03]
```

如果用户已经提供环境编号，Agent 可以直接查规则。Agent RAG 的区别在于**检索时机和查询词由 Agent 决定**。每一次具体检索仍由普通向量查询完成。已知一次检索就能取得所需证据时，两步 RAG 更容易调试。
