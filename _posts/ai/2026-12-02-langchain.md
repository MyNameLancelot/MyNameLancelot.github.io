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

在运行目录的 `.env` 中配置 DeepSeek。

```dotenv
DEEPSEEK_API_KEY=your-api-key
DEEPSEEK_BASE_URL=https://api.deepseek.com
```

`invoke()` 会把字符串包装成用户消息，阻塞到模型返回 `AIMessage`。正文读 `text`，接口返回的 token 用量读 `usage_metadata`，其中通常有 `input_tokens`、`output_tokens` 和 `total_tokens`。排查完整响应时可以打印 `answer.model_dump_json(indent=2)`。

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
print(answer.usage_metadata)
```

### 流式输出

`stream()` 逐次返回 `AIMessageChunk`。用 `chunk.text` 逐块读取文本，用 `+` 按顺序合并消息块。以下流式、批量和异步片段沿用上面的 `model`。

```python
from langchain_core.messages import AIMessageChunk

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

### 批量与异步调用

对这里的 DeepSeek 模型，LangChain 为每个输入并发发起独立请求，`max_concurrency` 限制并发数。`batch()` 按输入顺序返回，`batch_as_completed()` 逐个返回已完成的结果及原始下标。

```python
from langchain_core.runnables import RunnableConfig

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

异步接口对应 `ainvoke()`、`astream()` 和 `abatch()`。`astream()` 用 `async for` 消费，其余两个调用用 `await`。

```python
import asyncio

from langchain_core.runnables import RunnableConfig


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

### 超时、重试与备用模型

`max_retries` 设定 SDK 的额外重试次数，`stop_after_attempt` 设定 Runnable 的总尝试次数。把 `with_retry()` 放在 `with_fallbacks()` 内层，并设 `max_retries=0`，这里主模型遇到超时或 5xx 最多尝试两次，耗尽后调用备用模型一次。鉴权错误直接抛出，所有候选都失败时 `invoke()` 也会抛出异常。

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

### 调用参数与运行元数据

用 `configurable_fields` 声明允许单次覆盖的参数，在 `config["configurable"]` 传入新值。`temperature` 和 `max_tokens` 会发给 DeepSeek，`run_name`、`tags` 和 `metadata` 则标记本次 LangChain 运行。请求开始时可从回调读这些字段，实际响应模型从 `answer.response_metadata` 读取。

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

```text
运行名称 explain-python-dict
标签 ['python', 'example']
自定义元数据 {'lesson': 'runtime-config'}
本次模型参数 {'temperature': 0.8, 'max_tokens': 128}
```

## 二、消息与提示词模板

### 多轮对话与历史消息

`SystemMessage` 放系统指令，`HumanMessage` 放用户输入，`AIMessage` 保存模型回复。直接调用聊天模型时，由应用维护消息列表。每轮追加新问题，调用后再把回复加进去，下一轮把整份列表交给模型。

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

### ChatPromptTemplate 与 MessagesPlaceholder

`ChatPromptTemplate.invoke()` 填充模板并返回 `ChatPromptValue`。普通变量如 `{question}` 填进一条消息，`MessagesPlaceholder("history")` 在指定位置插入整组消息，保留各自的角色。`optional=True` 允许首轮省略 `history`。`prompt.partial(subject="Python")` 预填固定变量，`to_messages()` 则取出渲染后的消息列表，可直接交给模型。

```python
from langchain_core.messages import AIMessage, HumanMessage
from langchain_core.prompts import ChatPromptTemplate, MessagesPlaceholder

prompt = ChatPromptTemplate.from_messages([
    ("system", "你是 {subject} 学习助手，请用一句话回答。"),
    MessagesPlaceholder("history", optional=True),
    ("human", "{question}"),
])
prompt = prompt.partial(subject="Python")

history = [
    HumanMessage("我叫小王。"),
    AIMessage("你好，小王！"),
]
prompt_value = prompt.invoke({
    "history": history,
    "question": "我叫什么名字？",
})

# system 你是 Python 学习助手，请用一句话回答。
# human 我叫小王。
# ai 你好，小王！
# human 我叫什么名字？
for message in prompt_value.to_messages():
    print(message.type, message.text)
```

### 图片消息

用 `HumanMessage(content_blocks=[...])` 组合文本和图片。`content` 保存消息内容，`text` 提取纯文本，`content_blocks` 提供带类型的内容块。示例只构造消息。用 URL 传图时，图片地址必须可访问，模型接口也须支持图片输入。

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

## 三、工具定义与执行

### 参数结构与校验

`@tool` 默认根据函数签名生成参数结构，`description` 用于向模型说明用途。需要默认值、字段描述或取值范围时，可以显式传入 Pydantic `args_schema`。

`format_flat` 暴露 `page` 和 `edition`，由工具函数构造业务对象。若函数只接收 `position`，使用 `format_nested` 的写法，让框架从类型注解生成嵌套结构，并在执行前把字典校验成 `ReadingPosition`。给单个 `position` 形参直接绑定 `args_schema=ReadingPosition` 会把两个字段展开成关键字参数，与函数签名不匹配。

```python
from langchain_core.tools import tool
from pydantic import BaseModel, Field, ValidationError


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
print(format_flat.invoke({"page": 28}))  # 使用默认版本

try:
    format_flat.invoke({"page": 0})
except ValidationError as error:
    print("校验失败的字段", error.errors()[0]["loc"][0])
```

### 调用与回传

`bind_tools()` 把工具名、说明和参数结构发给模型。模型把工具名、参数和调用 ID 放在 `AIMessage.tool_calls`，应用逐项执行。传入 `call["args"]` 可以直接取函数返回值，传入完整的 `ToolCall` 则得到带 `tool_call_id` 的 `ToolMessage`。回传时保留原问题和模型的工具请求，为每个调用追加一条对应的结果。流式调用要先合并分散的参数片段，等请求完整后再执行。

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

可以在 `bind_tools()` 中设置 `tool_choice`。默认 `"auto"` 允许模型直接回答，`"none"` 禁用工具，`"required"` 要求至少请求一个工具，`tool_choice=check_stock.name` 则指定库存工具。DeepSeek Chat Completions 在 `"required"` 或指定工具名时需要关闭思考模式。

### 错误处理

工具参数在函数执行前校验。下面的 `b="三"` 会触发校验错误，`b=0` 则进入函数后触发业务错误。直接调用工具时，未配置处理器的校验异常和 `ToolException` 会抛给调用方。`handle_validation_error` 可以把字段路径和原因写进错误消息，`handle_tool_error=True` 会采用 `ToolException` 的错误说明。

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

## 四、结构化输出

### 工具调用

`with_structured_output(BookInfo, method="function_calling")` 将 `BookInfo` 转成工具定义。模型把数据填进工具调用参数，LangChain 取出参数交给 Pydantic 校验。这条路径只用工具调用协议承载数据，无需实现同名的 Python 函数。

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

`method="json_mode"` 给 Chat Completions 请求加上 `"response_format": {"type": "json_object"}`。请求约束的是 JSON 格式，字段要求和 JSON 示例仍由提示词给出。`BookInfo` 留在本地，`PydanticOutputParser` 解析 `AIMessage` 正文后调用 `BookInfo.model_validate(data)`。服务端即使返回了合法 JSON，缺少 `year` 或违反 `year >= 1` 也会在应用端校验失败。

DeepSeek 可能返回只有空格的正文，示例用 `raw.text.strip()` 检查。若响应的 `finish_reason="length"`，示例使用的 OpenAI 兼容 SDK 会在解析响应时抛出 `LengthFinishReasonError`，应在 `invoke()` 外捕获。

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

### JSON Schema

要把字段结构发给服务端，使用 `method="json_schema"`。下面用 `model_provider="openai"` 和 `use_responses_api=True` 调用 DeepSeek 的 Responses API，`reasoning={"effort": "none"}` 关闭思考，`strict=True` 请求按 Schema 生成。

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

`include_raw=True` 保留原始 `AIMessage`（`raw`）、解析对象（`parsed`）和本地解析异常（`parsing_error`）。没有提取到对象时 `parsed` 可能为 `None`，即使 `parsing_error` 为空也要检查它。超时、鉴权失败或服务端拒绝 Schema 时，`invoke()` 会直接抛出请求异常。关闭 `include_raw` 后，本地解析异常也通常直接抛出。

下面两条合法 JSON 分别因缺少年份和年份类型错误而校验失败。把 `1870` 写成 `1970` 仍可通过校验。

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

## 五、Agent 执行过程

### 工具循环与超步限制

`create_agent()` 把手动执行、回传工具结果的循环封装成 LangGraph 图。模型返回工具请求时转到 `tools` 节点，工具结果写入状态后回到 `model`。下面先查单价，再把查到的价格传给计算工具，正常路径是 `model → tools → model → tools → model`。运行结束后，`agent.invoke()` 返回的 `result["messages"]` 仍保留这条调用链。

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

模型发出的 `tool_calls` 在下一超步执行，同一批互不依赖的工具调用可以在一个超步内并行执行。`recursion_limit` 写在 `config` 顶层，限制图在本次运行中推进的超步数，部分中间件钩子也会作为图节点计入。将示例的值设为 `1` 可以触发 `GraphRecursionError`。

### 结构化返回

`with_structured_output()` 约束一次模型调用。Agent 的 `response_format` 则为整次运行指定最终结果结构，业务工具可以先查数据，应用从 `result["structured_response"]` 读取校验后的对象。直接传入 `BookInfo` 等类型时，LangChain 根据模型能力选择策略。需要固定路径时显式指定 `ToolStrategy` 或 `ProviderStrategy`。

#### ToolStrategy

`check_stock` 查询库存，`ToolStrategy(StockResult)` 另行提供用于提交最终字段的工具。LangChain 校验提交参数后将 `StockResult` 写入状态。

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

#### ProviderStrategy

`ProviderStrategy` 使用服务端的原生结构化输出。下面沿用 DeepSeek Responses API。同时注册业务工具时，接口必须允许在同一请求中混用工具调用和原生结构化输出。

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

### 工具直接返回

报销示例由模型提取部门和金额，工具查成本中心并组装记录。`response_format="content_and_artifact"` 将工具返回的 `(content, artifact)` 封装进同一条 `ToolMessage`。后续调用模型时，`content` 作为工具结果传回。业务对象放在 `artifact`。

这个例子开启了 `return_direct=True`，工具成功后 Agent 直接结束，从最后一条消息的 `.artifact` 取记录即可。如果流程还要调用下一个工具，可以在上一条结果写入状态后，从框架注入的 `ToolRuntime` 读取 `runtime.state["messages"]`，按调用 ID 找到对应的 `ToolMessage`。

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

### 流式事件

`stream(version="v2")` 返回含 `type`、`ns` 和 `data` 的事件。按 `type` 读取对应的 `data`。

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

## 六、中间件

### 执行顺序

在 `create_agent(middleware=[...])` 中注册钩子。包装钩子按注册顺序进入，按相反顺序返回，例如 `[outer, inner]` 的进入顺序为 `outer → inner → model`。

| 钩子 | 什么时候执行 |
| --- | --- |
| `before_agent` / `after_agent` | 整次运行开始和结束时。 |
| `before_model` / `after_model` | 模型节点的前后。工具执行后如果又回到模型节点，还会经过这组钩子。 |
| `wrap_model_call` | 包住一次模型调用。可以在调用 `handler(request)` 前修改请求，也可以在其返回后处理结果。 |
| `wrap_tool_call` | 包住一次具体工具调用。 |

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

### 动态提示词

`@dynamic_prompt` 封装的是 `wrap_model_call`。应用用 `context_schema` 声明上下文，在 `agent.invoke(..., context=...)` 传值，中间件从 `request.runtime.context` 读取。框架把函数返回的字符串包装成 `SystemMessage`，通过 `request.override(system_message=...)` 替换当前模型请求的系统指令，再交给 `handler()`。消息历史保留原来的角色。工具执行后再次调用模型时，会重新计算系统指令。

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
```

### 工具错误

多个工具可以共用一个 `wrap_tool_call`。示例捕获预期的 `ToolException`，带上原调用 ID 构造 `status="error"` 的 `ToolMessage`。其余异常继续向上传播。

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

### 人工审批

`HumanInTheLoopMiddleware` 在命中审批策略的工具执行前暂停。用 `version="v2"` 调用后，从 `result.interrupts` 读取工具名、参数和允许的决定，再通过 `Command(resume=...)` 恢复同一线程。一次暂停有多个待审调用时，按原顺序提交决定，并用对应的 `interrupt.id` 回传。

`approve` 执行原请求，`edit` 执行修改后的参数，`reject` 把拒绝原因反馈给 Agent。示例中的 `InMemorySaver` 只能在同一进程内恢复，跨进程要用共享的持久化 checkpointer，并沿用原 `thread_id`。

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

### 调用限额

`recursion_limit` 计图超步。限制模型或工具的调用次数时，分别配置 `ModelCallLimitMiddleware` 和 `ToolCallLimitMiddleware`。下面从同一线程发起两次库存查询，切换 `scope` 后观察实际工具执行次数。

| 设置 | 计数范围 |
| --- | --- |
| `run_limit=1` | 每次 `invoke()` 有自己的额度。同一线程下一轮重新计数。 |
| `thread_limit=1` | 使用 checkpointer 时，额度随同一 `thread_id` 的状态延续。 |
| `ModelCallLimitMiddleware(run_limit=1)` | 一轮最多调用模型一次。查完工具再让模型解释通常需要第二次调用。 |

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

工具限额默认使用 `exit_behavior="continue"`。超限调用会收到错误反馈，Agent 仍可以调用模型作答。

### 重试与降级

将 `ModelFallbackMiddleware` 注册在 `ModelRetryMiddleware` 前面。内层先按 `retry_on` 重试，`on_failure="error"` 让失败继续抛给外层。外层 fallback 也可以接手未被 `retry_on` 匹配的异常，备用请求仍会经过内层重试。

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

### 工具筛选与模拟

`LLMToolSelectorMiddleware` 先调用模型，在候选工具里筛出最多 `max_tools` 个交给主模型。`LLMToolEmulator` 则拦截指定的执行请求，由模型生成模拟结果。切换下面的 `mode` 可以从打印记录看出真实库存函数是否执行。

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

### 待办清单

通过 `middleware=[TodoListMiddleware()]` 注册 `write_todos`，中间件会在包装模型请求时加入计划指令。`write_todos` 每次调用都整体替换状态中的 `todos`。`result.get("todos", [])` 返回清单，清单项状态为 `pending`、`in_progress` 或 `completed`。

## 七、记忆、状态

| 数据 | 存储 | 读取方式 |
| --- | --- | --- |
| Agent 运行状态 | LangGraph checkpointer | 用 `thread_id` 恢复，指定 `checkpoint_id` 读取旧快照。 |
| 前端展示的完整问答 | 应用的 `chat_messages` 表 | 按业务会话 ID 和消息序号分页。 |
| 跨会话的偏好和事实 | 应用业务表或 LangGraph Store | 按用户命名空间和键读取，或做相关性检索。 |

### 短期记忆

接入 checkpointer 后，同一 `thread_id` 的下一次调用只需要提交新问题。Agent 恢复上一次的状态，由消息 reducer 合并新消息。`get_state(config)` 读取当前快照，`get_state_history(config)` 从新到旧枚举历史快照。`InMemorySaver` 把这些数据留在进程内。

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

### 裁剪与摘要

在 `wrap_model_call` 中用 `trim_messages()` 裁剪，再通过 `request.override(messages=...)` 提交给模型，只影响当前请求。`SummarizationMiddleware` 在模型节点前运行，将旧消息替换为摘要，后续快照从摘要和保留的近期消息继续累积。

`trigger` 设定触发阈值，`keep` 设定保留窗口，均可按消息条数或 token 配置。切分时会考虑工具请求与结果的配对。`model` 指定摘要模型，`token_counter` 负责计数或估算，`summary_prompt` 用 `{messages}` 插入待压缩的历史，可明确要求保留用户目标和约束。

下面用同样的三条历史消息分别运行两种处理。摘要以带 `lc_source="summarization"` 的 `HumanMessage` 写入状态。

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

`ContextEditingMiddleware` 的 `ClearToolUsesEdit` 用于缩短旧工具结果。达到 `trigger` 的 token 阈值后，`keep=1` 保留最近一项工具结果，其余结果替换为占位文字。占位消息沿用原 `tool_call_id`，Agent 状态仍保存原文。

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

### MySQL 持久化

先创建目标数据库，再把 DSN 写入 `.env`。`PyMySQLSaver` 由 `langgraph-checkpoint-mysql[pymysql]` 提供，首次使用或升级后调用 `saver.setup()`。示例的第二次对话触发摘要，重连后用同一 `thread_id` 读回状态，并按时间顺序打印 C1 到 C8 的实际检查点 ID。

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

#### 检查点表

以下字段以 `langgraph-checkpoint-mysql 3.0.0` 为例。

| 表名 | 主要字段与职责 |
| --- | --- |
| `checkpoints` | `checkpoint_id` 标识状态快照，`parent_checkpoint_id` 指向产生它的上一份快照。`checkpoint.channel_versions` 记录各字段版本，简单的标量值可以放进 `checkpoint.channel_values`。 |
| `checkpoint_blobs` | 按 `channel` 和 `version` 保存序列化的字段值。`channel="messages"` 的一个版本保存当时完整的消息列表，示例里用 MessagePack 编码。 |
| `checkpoint_writes` | 保存基于某份快照执行的任务写入。`checkpoint_id`、`task_id`、`idx` 定位一次写入，`channel`、`type` 和 `blob` 描述写入的字段、编码和值。 |
| `checkpoint_migrations` | `v` 记录已执行的表结构迁移编号。 |

读取 `messages` 时，先取 `checkpoints.checkpoint.channel_versions.messages`，再用 `thread_id`、检查点命名空间、`channel` 和版本匹配 `checkpoint_blobs`。消息未变更的快照可以引用同一版本。迁移时，`setup()` 从 `checkpoint_migrations` 读取最大 `v`，按顺序执行尚未应用的 SQL，每条成功后登记编号。示例使用的 3.0.0 在 MySQL 中执行完迁移后，`MAX(v)` 为 `21`。

```sql
SELECT MAX(v) AS current_version FROM checkpoint_migrations;
```

#### 摘要时间线

U1、U2 是两轮用户输入，A1、A2 是对应的模型回复，S 是摘要。第一轮输入先写入 `__start__` channel，起始节点提交后由 reducer 合并进 `state["messages"]`。第二轮合并后达到三条消息，触发摘要并保留 U2。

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

摘要节点在 C6 对应的 `checkpoint_writes` 中提交清除指令和 `[S, U2]`。reducer 应用这份更新后，C7 的 `checkpoint.channel_versions.messages` 指向新 blob M4，其中保存完整的 `[S, U2]`。只要 C6 和 M3 还在，就能顺着 `parent_checkpoint_id` 回读摘要前的历史。

#### SQL 查询

把线程 ID 换成示例输出的实际值，查询根命名空间下每份快照所引用的消息 blob。`LEFT JOIN` 保留尚无消息 blob 的起始快照。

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

用 C6 的实际 `checkpoint_id` 查询摘要节点提交的消息写入。

```sql
SELECT w.task_id, w.idx, w.channel, w.type, OCTET_LENGTH(w.`blob`) AS bytes
FROM checkpoint_writes AS w
WHERE w.thread_id = '替换成示例打印的线程 ID'
  AND w.checkpoint_ns = ''
  AND w.checkpoint_id = '替换成示例打印的 C6 ID'
  AND w.channel = 'messages'
ORDER BY w.task_id, w.idx;
```

需要解码后的正文时，可从 `get_state_history(config)` 取得目标快照的 `snapshot.config`，再读取 `agent.get_state(snapshot.config).values["messages"]`。

### 长期记忆

两个会话使用不同的 `thread_id`，通过同一个 `user_id` 共享偏好。应用将偏好写入 `(user_id, "preferences")` 命名空间下的 `answer_style` 键，动态提示词在新的学习线程中读取它。下面从应用层调用 `store.put()`，也可以由工具通过 `ToolRuntime.store` 写入。示例用的 `InMemoryStore` 随进程退出而清空。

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

### 语义检索

知道键就用 `get(namespace, key)`。按主题查询时，在 Store 的 `index` 中配置 `fields`、`dims` 和 `embed`，用同一套 embedding 写入和检索。示例手写二维向量来观察 `search(namespace, query=..., limit=2)` 的排序。`limit` 限制候选数，示例仍会返回得分为 0 的结果。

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

## 八、RAG

```text
入库  文件 → 解析 → 切分 → 向量化 → 写入索引
问答  问题 → 检索 → 拿到片段及出处 → 交给模型回答
```

LangChain 的 `Document.page_content` 放参与检索的正文，`metadata` 保留生成引用和回查原文需要的文件名、章节或页码。

### 文件加载

下面用 `python-docx`、`python-pptx` 和 `pypdf` 读取运行目录中的文件。表格按行转成文本，来源文件和位置写入 `Document.metadata`。

| 格式 | 基础加载能得到什么 | 还需要额外解析的内容 |
| --- | --- | --- |
| DOCX | 按 Word 正文顺序读取段落和表格。 | 标题层级、合并单元格、表头与行列关系。 |
| PPTX | 按幻灯片读取文本框和表格。 | 嵌套图形、流程图、图片中的信息。 |
| PDF | 按页读取文字层。 | 扫描页 OCR、双栏阅读顺序和跨页表格。 |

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

### 文档切分

对 Markdown 先用 `MarkdownHeaderTextSplitter` 分章节，再用 `RecursiveCharacterTextSplitter` 拆长段。这里的 `chunk_size` 按字符计，`chunk_overlap` 设定块间重叠，实际边界取决于分隔符。`split_documents()` 会保留来源和章节元数据。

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

### Docling 结构与切块

对于表格，检索时需要保留表头与行列关系，回查时还需要页码和元素引用。Docling 的 `body.children` 按解析后的阅读顺序引用元素，正文和表格分别存在 `texts`、`tables` 等列表中。`prov` 记录页码和可用的页面坐标。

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

`HybridChunker` 按文档结构和 tokenizer 预算切块。标题和图注相同的相邻短块可以合并，表格切块时可以重复表头。`contextualize(chunk)` 把标题等上下文加回检索文本，`chunk.meta.doc_items` 则保留来源元素。这段代码需要 `docling` 和本地 PDF，首次运行可能下载解析模型和 tokenizer。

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

只需要 LangChain `Document` 时，可以使用 `langchain-docling` 的 `DoclingLoader`。`DOC_CHUNKS` 默认用 `HybridChunker`，每块生成一个带上下文的 `Document`，元素引用可以从 `document.metadata["dl_meta"]["doc_items"]` 的各个 `self_ref` 取得。`MARKDOWN` 将每份输入生成一个 Markdown `Document`，供应用自行切分。

### 回查原文

向量索引保存块正文及定位字段，完整 Docling JSON 可用带版本的 `doc_id` 另存。命中下面的遥控器归还时间后，用块的 `item_ref` 找到 `#/tables/0`，即可取出整张表一起比较其他设备。这段代码用手工构造的数据演示，不依赖解析器。实际入库时，一块对应多个元素就保存所需的全部引用，并保证索引与源 JSON 出自同一次解析，重新解析可能改变元素编号。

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

### 向量入库

用同一个 embedding 处理入库正文和查询。下面用手写的主题向量演示 Chroma 的持久化、重开集合和按栏目过滤。长期保存时用固定的 `persist_directory` 和集合名。`similarity_search_with_score()` 返回距离，示例里相同向量的距离是零。`k` 控制候选数，`filter` 限定搜索范围。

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

### 两步 RAG

程序先调用 retriever，再把命中文本连同出处编号交给模型。如果固定一次检索就能拿到证据，这条路径更容易调试。排查时先看打印的 `context` 是否包含答案，再核对回复中的引用编号。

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

### Agent RAG

将检索做成工具后，由 Agent 决定查询时机和查询词，每次检索仍是普通向量查询。下面的问题只给了项目名称，Agent 先查目录拿到 `UAT-3`，再用这个编号查访问规则。如果用户已提供环境编号，可以直接查规则。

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
