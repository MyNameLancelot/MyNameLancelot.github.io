---
layout: post
title: "Agent Skills：原理与实践"
date: 2026-12-10 00:00:00 +0800
categories: ai
keywords: "Agent Skills, Codex, Claude Code, Deep Agents"
description: "从 Skill 结构、运行机制、渐进式披露到 Codex、Claude Code 和 Deep Agents 集成的实践指南。"
---

# 一、认识 Skills

你给购物 Agent 发来“罗技 MX Master 3S”，想知道京东、淘宝和拼多多哪家便宜。它搜到了三个数字，顺手按价格排序。点开最便宜的一条，才发现那是鼠标脚贴的价格。另一个结果确实是鼠标，但标价只对首次下单的账号有效。

这个 Agent 已经会搜索和读页面，问题出在搜索之后。它得先确认商品、版本和成色，再区分商品价、运费和优惠门槛。即使找到了同一款鼠标，寄上海的运费也可能和寄其他城市不同。把这些数字直接排在一起，表格越整齐，越容易让人误以为它们可以比较。

可以把这套方法写成 `product-price-compare` Skill。用户给出商品名称后，Skill 指导 Agent 先锁定型号，按平台找报价，把结果整理成统一格式，再按同款、同收货地、同优惠条件比较。退回一个“券后 ¥399”的数字也有用，前提是把首单条件说清楚，让它留在单独的报价栏里。

搜索工具负责取回平台结果。Skill 给模型的是一套处理结果的规则，例如分类目、核对型号、报告没查到的平台。金额加总和排序可以交给脚本，模型则处理商品名歧义和结果解释。普通聊天里，如果用户只问这只鼠标手感怎样，就无需加载比价流程。购物应用也可以把“输入一个商品名”设成比价入口，由产品界面补足用户意图。

下文用“罗技 MX Master 3S，黑色、国行全新，寄上海”跑一次完整流程。

# 二、Skill 的结构

比价 Skill 的入口是 `SKILL.md`。各平台的原始报价会随查询变化，示例只把比较规则、脚本和模板装进 Skill。

```text
product-price-compare/
├── SKILL.md
├── references/
│   └── pricing-rules.md
├── scripts/
│   └── rank_offers.py
└── assets/
    └── comparison-template.md
```

宿主发现这个 Skill 时，会从 `SKILL.md` 的文件头提取名称和描述。

```yaml
---
name: product-price-compare
description: 按商品名称或型号对比京东、淘宝和拼多多的价格。用户想知道同款哪里更便宜、含运费多少钱，或在比价入口只输入商品名时使用。
compatibility: 需要宿主提供可访问的商品查询来源和 Python 3 执行环境。
---
```

开头两个 `---` 围出 YAML Front Matter。Agent Skills 规范要求 `name` 和 `description`。`name` 要与父目录同名，长 1～64 字符，可用小写字母、数字和连字符，连字符不能连续出现或放在首尾。`description` 长 1～1024 字符，应说明用途和触发时机。

`compatibility` 是可选字段，用来说明依赖。写上“需要查询来源”可以提醒宿主或部署方，平台数据需要另行接入。规范还定义了 `license`、字符串到字符串的 `metadata`，以及实验性的 `allowed-tools`。Claude Code 的 `context: fork` 和 Codex 的 `agents/openai.yaml` 属于各自的扩展，具体含义由相应宿主解释。

YAML 后面的 Markdown 正文给出了查询顺序和无法查询时的处理办法。容易变化的比较口径，比如新客价和运费怎么处理，放在 `references/` 中。统一金额和排序交给 `scripts/`，结果模板放进 `assets/`。这三个目录是规范推荐的组织方式。

# 三、运行过程

用户在比价入口输入“罗技 MX Master 3S，黑色、国行全新，寄上海”。模型怎么知道有一份比价指南可用？把指南交给它的是运行 Agent 的应用，也叫宿主。宿主负责组装每一轮模型请求，执行模型提出的工具调用，再把结果带回下一轮。

在首次请求前，宿主可以扫描配置好的工作区、插件或远端存储，找到各个 Skill 的 `SKILL.md`。它从 Front Matter 里提取名称和描述，连同文件路径或资源标识编成目录，放进系统消息或工具说明。扫描哪些来源、如何处理重名、何时刷新目录，由宿主决定。此时模型能从 `product-price-compare` 的描述判断它适合当前任务，具体比价步骤还在文件里。

如果宿主已经提供文件读取工具，模型只需按目录里的路径发出一次读取请求。下面是简化的消息记录。

```text
system     product-price-compare：比较同款商品在不同平台的到手价。
           入口：/skills/product-price-compare/SKILL.md
user       罗技 MX Master 3S，黑色、国行全新，寄上海。
assistant  tool_call read_file("/skills/product-price-compare/SKILL.md")  [调用 1]
tool       [调用 1] 返回 SKILL.md，其中包括比价步骤和资源路径。
```

宿主用调用 ID 将文件内容和读取请求配对，一起交给下一轮模型调用。模型这时才读到如何筛选同款、处理优惠，这一步就叫激活。接下来，它通过函数调用（Function Calling）向宿主提交三个 `search_offers` 请求。宿主校验参数，可以直接调用平台 API，也可以通过 MCP 连接商品查询服务。查哪几个平台由比价指令指导，能查到什么取决于连接器及其授权。

```text
assistant  search_offers(platform="jd", query="罗技 MX Master 3S 黑色 国行 全新", region="上海")  [调用 2]
assistant  search_offers(platform="taobao", query="罗技 MX Master 3S 黑色 国行 全新", region="上海")  [调用 3]
assistant  search_offers(platform="pdd", query="罗技 MX Master 3S 黑色 国行 全新", region="上海")  [调用 4]
tool       [调用 2] 京东：商品价 ¥459，包邮，普通价，报价标识 jd-demo。
tool       [调用 3] 淘宝：商品价 ¥429，运费 ¥10，普通价，报价标识 tb-demo。
tool       [调用 4] 拼多多：查询超时。
```

假设两条成功的报价都采集于北京时间 10:00，已确认是同款、寄往上海且有货。排序脚本算出淘宝含运费 ¥439、京东 ¥459。模型还要按 `SKILL.md` 指定的相对路径读取输出模板。路径以 Skill 根目录为起点，宿主把模板正文作为工具结果返回。

```text
assistant  tool_call read_file("/skills/product-price-compare/assets/comparison-template.md")  [调用 5]
tool       [调用 5] 返回模板，以下节选表头和结论栏：
           | 平台 | 商品价 | 运费 | 可比总价 | 报价标识 |
           结论：<可比报价中的最低总价及适用条件>
```

模板给出了要填的栏目，金额和平台状态来自前面的查询。模型把两者放到一起，用户看到的答复可以是这样：

> **罗技 MX Master 3S 比价** · 黑色、国行全新，寄上海  
> 报价来自京东和淘宝的商品查询，采集时间为 2026 年 12 月 9 日 10:00（北京时间）。
>
> | 平台 | 商品价 | 运费 | 可比总价 | 报价标识 |
> | --- | ---: | ---: | ---: | --- |
> | 淘宝 | ¥429 | ¥10 | **¥439** | `tb-demo` |
> | 京东 | ¥459 | ¥0 | ¥459 | `jd-demo` |
>
> 两条普通报价中，淘宝含运费便宜 ¥20。拼多多本次查询超时，价格待核实。

# 四、渐进式披露

用户问一只鼠标寄到上海要多少钱。模型需要记住鼠标的型号和收货地，稍后还要核对三家平台返回的价格、运费和优惠条件。这些信息都要放进有限的上下文窗口。假设购物 Agent 装了 40 个 Skill，每份正文平均 1,500 Token。如果一开始就把所有指令发给模型，第一条报价还没回来，选购、售后等流程就已经占去了约 60,000 Token。照这样加载，每多装一个 Skill，即使这次查价用不上它，留给报价详情和对话历史的空间也会少一些。

第一轮要解决的问题很小：哪一个 Skill 能查价？给模型一份目录就够了。每项列出名称、用途描述以及路径或资源标识，模型凭这些元数据（Metadata）就能选出 `product-price-compare`。选中后再读比价步骤，遇到需要判断的优惠条件时再查准则。这种随任务进展逐步提供内容的方式称为渐进式披露（Progressive Disclosure）。宿主在编目录时可能已经从磁盘或远端读取了整份 `SKILL.md`，但只有实际放进模型请求的文字才占上下文。

模型选中比价 Skill 后，指令（Instructions）才进入上下文。读到 `SKILL.md`，模型知道要按收货地查询各平台、如何处理超时，也知道判断运费和优惠时该打开哪份准则。接下来的材料会在不同轮次出现。假设宿主暂时保留全部历史，每轮请求可以在已有内容上增加这些信息：

| 模型此刻要做的决定 | 这一轮新看到的内容 |
| --- | --- |
| 选用哪个 Skill | 用户的询价，加上候选 Skill 的目录 |
| 到哪些平台查价 | `SKILL.md` 返回的比价步骤 |
| 接下来要读取什么 | 京东、淘宝的报价，以及拼多多超时的状态 |
| 哪些报价可以交给排序工具 | `references/pricing-rules.md` 中关于同款、运费和优惠条件的规则 |
| 哪些结果可以写进答复 | 排序工具返回的含运费总价和附条件报价 |
| 如何呈现结果 | `assets/comparison-template.md` 返回的表头和结论栏 |

准则、脚本和模板都属于 Skill 随附的资源（Resources），它们占用上下文的方式各有不同。读取准则或模板时，工具返回的文字会出现在下一轮请求里。运行排序脚本时，Python 解释器可以直接从磁盘载入源码，模型只看到调用参数和工具返回的结果。

如果用户过了一会儿又说“再查一次拼多多”，Agent 得沿用上次确认的条件。长对话压缩后，摘要可能只留下鼠标型号，丢了“黑色、国行全新、寄上海”。重新读取 `SKILL.md` 可以找回“首单价单列”这条通用规则，但这次要哪种颜色、寄往哪里，还得从这次任务的记录里取。

这些记录可以由宿主统一保存，也可以由 Skill 约定何时保存、保存哪些字段。比如在比价 Skill 的正文里写明：每轮查询结束后，用随包脚本把商品规格、收货地、各平台报价、采集时间和查询状态写入当前任务的 `comparison.json`；收到补查请求时，先读回这份文件。实际读写由 Agent 调用脚本完成，前提是执行环境提供可写、在后续请求中仍可访问的存储。这样，即使对话已经压缩，Agent 也能按原条件补查拼多多，并根据采集时间判断京东和淘宝的旧报价是否也需要刷新。

# 五、开发 Skill

## SKILL.md

新建 `product-price-compare/` 目录，把下面的内容保存为 `SKILL.md`。`description` 里写上“同款哪里更便宜”和“含运费多少钱”，这样用户即使没说“比价”，模型也有依据选中它。正文按一次询价的顺序写，到了判断报价和生成答复的步骤，再给出相应的文件路径。

```markdown
---
name: product-price-compare
description: 按商品名称或型号对比京东、淘宝和拼多多的价格。用户想知道同款哪里更便宜、含运费多少钱，或在比价入口只输入商品名时使用。
compatibility: 需要宿主提供可访问的商品查询来源和 Python 3 执行环境。
---

# 跨平台商品比价

1. 确认商品的型号、版本、颜色和成色。名称可能对应多款商品时，先向用户确认。按用户给出的收货地查询运费，地区未知时注明运费待核实。
2. 用宿主提供的商品查询工具分别查询京东、淘宝和拼多多。保留报价标识、来源、采集时间和各平台的查询状态。平台超时或无权限时，说明还缺哪家的价格。
3. 读取 `references/pricing-rules.md`，核对同款、运费和优惠资格。需要排序时，调用宿主的报价排序工具，或运行 `scripts/rank_offers.py`，传入报价 JSON 文件、商品标识和收货地。脚本返回 `"source": "mock"` 时，把结果标为示例报价。
4. 读取 `assets/comparison-template.md`，按模板填写结果。指出已查到的普通报价中哪家含运费最低，单列需要会员或首单资格的价格。完成比价后结束任务。
```

## 其他 Markdown 资源文件

将以下内容保存为 `references/pricing-rules.md`。其中 `product_key` 是应用定义的商品标识，精确到型号、颜色、版本和成色。如果两家店用不同名称描述同一款鼠标，连接器可以从产品目录检索型号和别名，把匹配记录交给模型辅助核对（RAG）。确认是同款后，再把两条报价归到同一个 `product_key`。

```markdown
# 报价比较规则

- 用统一商品标识匹配型号、版本、颜色和成色。配件、不同套装和二手商品单独处理。无法核实同款的条目先标为待核实。
- 只比较同一收货地区、同一币种、确认有货且可购买的报价。人民币金额用整数分表示。含运费总价等于适用商品价加已确认运费，零运费与运费未知分别写 0 和 null。
- 普通可买的总价参与排序。首单和会员价另列，标明资格要求。资格、运费或库存未知的条目保留原因，不参与排序。
- 保留平台、报价标识、采集时间和平台查询状态。超时或无权限属于查询失败，无搜索结果另记。只在查到的可比报价里判断最低价。
```

将以下内容保存为 `assets/comparison-template.md`。模板把可排序的结果和仍需说明的报价分开，避免误将一个便宜数字当成普遍可得的价格。

```markdown
# 商品比价

商品和规格：<型号、版本、成色>
收货地：<地区>
来源和采集时间：<查询来源和采集时间>

| 平台 | 商品价 | 运费 | 可比总价 | 报价标识 |
| --- | ---: | ---: | ---: | --- |

附条件报价：<平台、价格、所需资格>
待核实：<平台、缺失的信息>
平台覆盖：<成功、无结果或不可用>

结论：<可比报价中的最低总价及适用条件>
```

## 脚本

将下面的程序保存为 `scripts/rank_offers.py`。命令行入口读取报价文件并传递参数。`compare()` 使用 mock，固定返回四组示例报价，方便观察宿主怎样使用脚本输出。

```python
import argparse
import json
from pathlib import Path


def compare(data, product, region):
    # Mock：保留调用接口，固定返回 MX Master 3S 寄往上海的示例结果。
    # 接入真实业务时，在这里校验 data 中的报价，按 product 和 region 筛选同款，
    # 区分购买资格，再按商品价加运费排序。下面的金额单位是分。
    return {
        "source": "mock",
        "captured_at": "2026-12-09T10:00:00+08:00",
        "platform_status": {"京东": "ok", "淘宝": "ok", "拼多多": "ok"},
        "comparable": [
            {"id": "tb-demo", "platform": "淘宝", "price_fen": 42900, "shipping_fen": 1000, "total_fen": 43900},
            {"id": "jd-demo", "platform": "京东", "price_fen": 45900, "shipping_fen": 0, "total_fen": 45900},
        ],
        "conditional": [{"id": "pdd-new", "platform": "拼多多", "total_fen": 39900, "reason": "new_customer"}],
        "unverified": [{"id": "pdd-freight", "platform": "拼多多", "reason": "price_or_shipping_unknown"}],
        "excluded": [{"id": "pdd-feet", "platform": "拼多多", "reason": "different_product"}],
    }


def main():
    # 三个参数都必填。--offers 指向报价 JSON 文件，type=Path 会将路径字符串转成 Path 对象。
    parser = argparse.ArgumentParser(description="Compare normalized CNY offers")
    parser.add_argument("--offers", required=True, type=Path)
    parser.add_argument("--product", required=True)  # 要比较的商品标识，对应报价里的 product_key
    parser.add_argument("--region", required=True)   # 收货地区，例如“上海”

    # 解析命令行参数。调用时传入 --region 上海，这里就能通过 args.region 取到字符串“上海”。
    args = parser.parse_args()
    try:
        # 读取并解析报价 JSON，把数据、商品标识和收货地区传给比价函数。
        data = json.loads(args.offers.read_text(encoding="utf-8"))
        result = compare(data, args.product, args.region)
    except (OSError, ValueError, TypeError) as error:
        # 报价文件读取或 JSON 解析失败时，将原因写到标准错误，并以状态码 1 退出。
        parser.exit(1, f"cannot compare offers: {error}\n")

    # 将结果作为 JSON 写到标准输出，方便宿主读取。ensure_ascii=False 让中文直接显示。
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
```

## 打包

要让同事用一条命令安装比价 Skill，可以把整个 `product-price-compare/` 目录装进 npm 包，在旁边放一个安装脚本 `install.cjs`。同事运行 `npx 包名 install` 时，`npx` 启动这个脚本，由它把 Skill 安装到 Agent 能找到的目录。

```text
shopping-skills/
├── package.json
├── install.cjs                     # npx 启动的命令入口
└── product-price-compare/          # 安装到目标 Agent 的目录
    ├── SKILL.md
    ├── references/pricing-rules.md
    ├── assets/comparison-template.md
    └── scripts/rank_offers.py
```

在外层 `shopping-skills/` 中创建 `package.json`。`bin` 指定 `npx` 要运行的入口，`files` 列出随包分发的内容。比价包的版本是 `0.1.0`，它依赖的安装工具是 `skills@1.10.1`。后者负责按目标 Agent 选择目录，需要 Node.js 22.20.0 或更高版本。

```json
{
  "name": "product-price-compare",
  "version": "0.1.0",
  "description": "跨平台商品比价 Skill",
  "bin": {
    "product-price-compare": "./install.cjs"
  },
  "files": ["install.cjs", "product-price-compare/"],
  "dependencies": { "skills": "1.10.1" },
  "engines": { "node": ">=22.20.0" }
}
```

为了让多个项目共用同一份比价规则，安装脚本默认向 `skills add` 传入 `-g --agent universal`。`-g` 表示为当前用户安装，`universal` 选择共享目录。按这个配置，比价 Skill 会装到 `~/.agents/skills/product-price-compare/`。从其他项目启动支持该目录的 Agent，也能找到这份 Skill。

可以参考把下面的程序保存为 `install.cjs`。对使用者，它提供 `--skill-agents` 参数，多个宿主用逗号分隔。对底层工具，它把这些名称展开成 `--agent codex claude-code` 这样的参数。

```javascript
#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const { parseArgs } = require("node:util");

const [command, ...options] = process.argv.slice(2);
if (command !== "install") {
  console.error("Usage: product-price-compare install [--skill-agents codex,claude-code]");
  process.exit(1);
}

const { values } = parseArgs({
  args: options,
  options: { "skill-agents": { type: "string" } },
});
const targets = values["skill-agents"] ?? process.env.PRODUCT_PRICE_COMPARE_SKILL_AGENTS ?? "universal";
const agents = targets.split(",").map((name) => name.trim());
if (agents.some((name) => !name || name.startsWith("-"))) {
  console.error("Expected comma-separated agent names, for example codex,claude-code");
  process.exit(1);
}

const cli = require.resolve("skills/bin/cli.mjs");
const source = path.join(__dirname, "product-price-compare");
const args = [cli, "add", source, "-g", "-y", "--agent", ...agents];
const result = spawnSync(process.execPath, args, { stdio: "inherit" });
if (result.error) console.error(result.error.message);
process.exitCode = result.status ?? 1;
```

```bash
# 在 shopping-skills/ 中执行。npm pack 生成 product-price-compare-0.1.0.tgz 压缩文件。
npm pack
```

## 安装

**本地包安装**

拿到打好的 `.tgz` 后，在压缩包所在目录执行：

```bash
# 默认安装到用户共享目录。npx 启动包内的 install.cjs，由它调用 skills add。
npx ./product-price-compare-0.1.0.tgz install

# 检查默认安装的入口文件。从其他项目启动支持该目录的 Agent，也能发现这份 Skill。
ls ~/.agents/skills/product-price-compare/SKILL.md

# 如果希望同时给 Codex 和 Claude Code 安装，可以改用这一条。
npx ./product-price-compare-0.1.0.tgz install --skill-agents codex,claude-code
```

**上传到 npm 仓库**

要让同事按名称安装，回到包含 `package.json` 的 `shopping-skills/` 目录，把 npm 包名改成自己有发布权限的名称。下面的 `@your-scope` 代表你的 npm 用户名或组织名，请先替换。Skill 在 `SKILL.md` 里的名字仍是 `product-price-compare`。

```bash
npm pkg set name="@your-scope/product-price-compare"
npm login
npm publish --access public --dry-run
npm publish --access public
```

发布后，同事就可以直接按包名安装。命令仍由包里的 `install.cjs` 处理，也可以用 `--skill-agents` 指定宿主。

```bash
# 将 @your-scope 换成发布账号或组织名。@latest 选择 latest 标签指向的版本，也可固定为 @0.1.0。
npx @your-scope/product-price-compare@latest install
```

# 六、框架实现

## Codex：调用策略特性

装好比价 Skill 后，用户既可能问“这只鼠标握着舒服吗”，也可能点名让 Codex 查三家平台的价格。如果平台查询按次计费，你可能希望只有用户点名比价时才启动这套流程。在`SKILL.md`同一个目录下添加 `agents/openai.yaml`：

```yaml
# 给 Codex 界面和 Skill 目录使用的展示配置。
interface:
  # 用户在 Skill 列表里看到的名称，不参与模型的触发判断。
  display_name: "商品比价"
  # 列表中的短说明，用来帮助用户快速判断它能做什么。
  short_description: "比较同款商品的含运费价格"
  # 用户显式选择 Skill 时，可以直接填入输入框的默认提示词。
  default_prompt: "用 $product-price-compare 比较同款商品的到手价"
# 控制模型能否根据任务描述自动选择 Skill。
policy:
  # false 表示模型不会仅凭任务描述自动选择；用户需在输入中显式写出
  # 需要在cli用$product-price-compare，或在客户端的 Skill 列表中点选它才能调用。
  allow_implicit_invocation: false
```

## Claude Code：上下文与模型

要让 Claude Code 单独核对三家平台的报价，先把第五章的 `product-price-compare/` 整个目录复制到项目的 `.claude/skills/` 下。如果那里已经有这份 Skill，直接编辑现有的 `SKILL.md` 即可。比价规则、输出模板和排序脚本都可以复用。下面是项目版 `.claude/skills/product-price-compare/SKILL.md` 的完整内容。

```markdown
---
name: product-price-compare
description: 比较指定商品在京东、淘宝和拼多多的含运费价格。
compatibility: 需要宿主提供商品查询工具；运行随包脚本需要 Python 3。
# 用户输入 /product-price-compare 时才能启动比价，Claude 不会根据聊天内容自行启动。
disable-model-invocation: true
# 在独立的子代理上下文中核价，完成后把结果带回主对话。子代理看不到主对话历史。
context: fork
# 选用通用子代理来执行下方步骤。它能查哪些平台，取决于可用工具和权限。
agent: general-purpose
# 本次子代理调用选用 Sonnet；主对话继续使用原来的模型。
model: sonnet
---

# 跨平台商品比价

本次比价条件：$ARGUMENTS

1. 从比价条件中提取商品型号、版本、颜色、成色和收货地。型号有歧义时，列出需要用户确认的规格，返回主对话后再继续。收货地缺失时，将受地区影响的运费标为待核实。
2. 用可用的商品查询工具分别查询京东、淘宝和拼多多。记录商品价、运费、库存、优惠资格、报价标识和采集时间。平台超时、无权限或无结果时，分别记录对应状态。
3. 读取 `${CLAUDE_SKILL_DIR}/references/pricing-rules.md`，按同款、同地区、同购买条件比较含运费总价。真实报价按查询结果计算。演练排序流程时，可运行 `${CLAUDE_SKILL_DIR}/scripts/rank_offers.py`，用 `--offers`、`--product`、`--region` 分别传入报价 JSON 文件路径、商品标识和收货地。脚本返回 `"source": "mock"` 时，须注明是示例报价。
4. 读取 `${CLAUDE_SKILL_DIR}/assets/comparison-template.md`，按模板返回结果。指出已核实的普通报价中哪家含运费最低，把首单价、会员价单列，并注明哪些平台还缺报价。
```

$ARGUMENTS 通用规范没有定义它，是 Claude Code 特有的占位符。比如用户输入 /product-price-compare MX Master 3S 寄上海，Claude Code 会先把正文里的 $ARGUMENTS 替换成 MX Master 3S 寄上海。

## Deep Agents

```python
from pathlib import Path

from deepagents import create_deep_agent
from deepagents.backends import FilesystemBackend

root = Path.home() / ".agents"
entry = root / "skills" / "product-price-compare" / "SKILL.md"
if not entry.is_file():
    raise FileNotFoundError(f"请先安装比价 Skill：{entry}")

agent = create_deep_agent(
    model="anthropic:claude-sonnet-4-6",
    backend=FilesystemBackend(root_dir=root, virtual_mode=True),
    # skills 注册 Skill 的父目录。中间件会先扫描各子目录的 SKILL.md，
    # 把 name 和 description 放进模型上下文；之后由模型按任务描述选择，
    # 再通过 read_file 按需读取正文和其他 Markdown 资源。这是普通加载路径。
    skills=["/skills/"],
)

question = (
    "请按比价规则和输出模板复核这两条示例报价，只使用已给出的数据。"
    "商品是罗技 MX Master 3S，黑色国行全新，寄上海。今天 10:00 采集，"
    "均有货、无优惠门槛：京东 ¥459 包邮（jd-demo），"
    "淘宝 ¥429 加运费 ¥10（tb-demo）。拼多多查询超时。"
)
result = agent.invoke({
    "messages": [{"role": "user", "content": question}],
    # pinned_skills 是显式加载。下一次模型调用前，中间件会将这个 Skill 的正文注入消息。
    # 它不保证模型一定遵守指令，也不会自动执行脚本、创建工具或改变模型。
    # 不需要强制指定时，可以删除下面这一项，让上面的 skills 配置走普通加载路径。
    "pinned_skills": ["product-price-compare"],
})
print(result["messages"][-1].text)
```
