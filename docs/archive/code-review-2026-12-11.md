# 代码评审 · 2026-12-11：面板的第一次「看得见」

> **归档文档**：本文为历史记录，不再维护；当前行为以 [当前文档索引](../README.md)、源码和测试为准。

> 评审对象：commit `ce0374f`（`feat(loop): the loop as one page, one artifact, and one team account`），
> 以及它渲染出来的真实页面（用户提供的截图，2317×1809，中文界面、深色主题）。
>
> 方法：先读代码，再对着截图逐项核对；随后用本机 Chrome 的无头模式
> 把面板与两份 HTML 工件截了图再读。此前关于「页面长什么样」的判断只能对着静态 HTML
> 和 CSS 级联规则推断，因此都标注为未验证。实际渲染后，落在该盲区里的问题一共有四类
> （换行、语言、对齐、层级）。
>
> 结论：9 处缺陷，全部已修并有测试或变异钉住；4 处记为观察项，未改（理由写在下面）。

## 一、截图里看得见的问题

### F1（中）判定徽章在窄列里被拆成两行 —— 已修

截图里「最近裁决」表的判定列显示为 **已拒 / 绝**、**已回 / 滚**、**已合 / 并**：胶囊被折成两行，
边框跟着断开。

原因是两个事实叠在一起：

- `.nb-verdict` 是 `inline-flex` 胶囊，没有 `white-space:nowrap`（`packages/dsh/client.js` 的样式表）；
- 这张表用 `table-layout: auto`，单元格可以收缩到 **min-content**；西文的 min-content 是一个单词，
  中文的 min-content 是**一个字**。于是「已拒绝」在空间不足时被拆成「已拒」+「绝」。

修法：给 `.nb-verdict` 加 `white-space:nowrap`。这不是「美化」——判定是这一列唯一要看的东西，
被拆开之后既读不出词，也看不出它是「一个」判定。

钉住的方式：`panel.mjs` 里断言样式表里 `.nb-verdict` 规则含有 `nowrap`（反向变异已验证会红）。
**局限**：这条断言只能证明规则存在，证明不了渲染结果；真正的验证仍然是浏览器。

## 二、读代码发现的问题

### F2（中）`nebis-ledger render --in X --out X` 会把账本换成页面 —— 已修

`cmdRender` 先读 `--in`、再写 `--out`。两者是同一个文件时，读会成功，写会把账本 JSON 覆盖成
HTML：账本没了，而页面还在描述它。`merge` 早就防过同一件事的另一面（它把 `--out` 从输入里排除）。

修法：解析后两个路径相同就拒绝，`exit 2`。新增测试断言「拒绝且文件没变」，变异（去掉守卫）已验证会红。

### F3（低）人写的拒绝理由旁边印着内核的 `manual` —— 已修

「最近裁决」里被「人」拒绝的那一行，先显示徽章「已拒绝」，再显示代码 `manual`，再显示那个人
自己写的话。徽章已经说了这是人的决定，`manual` 是内核给「人拒绝了」起的名字，重复且误导
（看起来像给这句话贴了个系统标签）。

修法：`reasonSource === 'human'` 的行不再打印 `manual`；内核的拒绝码照旧打印（那是读者要的稳定名字）。
测试同步改：断言人写的理由在、`manual` 不在。

### F4（低）`panel.js` 的团队路由有一个恒等三元 —— 已修

```js
return json(answer, answer.ok ? 200 : 200)
```

两个分支相同。改成 `json(answer)`。

### F5（低）`packages/ledger/src/render-html.mjs` 的 `table()` 有一个没人传的选项 —— 已修

`{ numeric = [], klass = () => '' }`：`klass` 在任何调用点上都没被传过。删掉。

### F6（低）`vetoOfProposal` 接受一个已经不再使用的 `home` —— 已修

第四轮把判定收进 `judgeProposal` 之后，预览不再自己读 home 目录；`home` 参数被收下并忽略。
一个「收下但不用」的参数会让人以为它生效了。删掉该参数，`explain.mjs` 的调用点同步更新。

### F7（低）两种语言各有一个没人用的键 `team.refused` —— 已修

团队区块用的是 `team.lower`，`team.refused` 是加进去之后没用上的。删掉（词典对齐测试仍然绿）。

## 三、真正打开它之后发现的问题

为核对真实渲染，使用本机的 Google Chrome（`--headless=new --screenshot`）把四张页面
各截了图再读：面板（1440 宽、860 宽各一张，折叠全开）、`report --write` 的产物、
`nebis-ledger render` 的产物。**这是本项目第一次看到真实像素**——前三轮所有「页面长什么样」的
判断都只能对着静态 HTML 和 CSS 规则推断。这一轮抓到三处，全部已修。

### F8（中）中文报告的「一页纸」是英文的

`report --write --locale zh` 生成的页面：标题、分区、列名、判定词几乎全是英文（`THE LOOP`、
`WAITING FOR A HUMAN (0)`、`DECIDED IN THIS WINDOW`、`KIND OF NO`），而同一页上的拒绝建议句
是中文——payload 已经按 `locale` 翻译了那一句，页面的标签却没跟上。这正是内核花力气避免的混排。

同一张截图还暴露两个相关的丢失：

- 「为什么」那一列印的是内核词 `manual` / `accepted`，而**人写的那句话不见了**——对读者来说
  那是唯一有用的一列；
- 页头带着存储库的绝对路径（`/Users/…/.nebis`），而这一页是「可以被带走、被转发」的东西。

修法：`report-html.mjs` 里建一张双语标签表，按 payload 的 `locale` 取词；「为什么」按桶分别给
——合并显示「已接受」、回滚显示「人工回滚」、被拒时**优先用人的那句话**，只有内核拒绝才显示码；
页头只留 scope 与窗口，去掉机器路径。类别标签仍取 `refusal.mjs` 的同一张表，不复制一份。

### F9（低）团队账本页：数字列的表头没跟着右对齐

只有 `td.num` 是右对齐，`th` 没有：于是 `RECORDS` 表头压在这一列数字的左边，`FAILED` /
`MERGES` / `ROLLBACKS` 同样错位。加一条 `th.num{text-align:right}`。

### F10（低）面板：「最近裁决」读起来像是「来路」的一部分

这个折叠块没有自己的标题，又紧跟在「来路」一节下面，渲染出来会以为它是查完来路之后的一块。
已挪到「来路」之前——它是循环自己的历史，而「来路」是查单条的工具。

### 顺带核对过的（截图与代码一致）

803 轮、146 条可学（18.2%）；6 批反思 = 2 有产出 + 4 空；7 条提案 = 2 合并 + 3 回滚 + 2 拒绝，
2/7 = 28.6%；三行下限日期；空状态卡与 `--scope user`；团队账本区块的「从不加进上面的数字里」；
860 宽下四张卡换成 3+1、箭头隐藏、判定徽章仍单行。

## 四、观察项（未改）

### O1 团队路由每次请求同步读整个账本

`team()` 用 `fs.readFileSync`，在 Host 的事件循环上读文件，并把整个文档交给浏览器，没有大小上限。
`nebis-ledger merge` 产生的文件通常是几 KB 到几 MB，所以现在没问题；真到「几千份报告」那一档，
应该按 mtime 缓存并加上限。**没有改**，因为现在的写法简单、可预期，而缓存要引入失效逻辑。

### O2 `panel.ledger` 相对路径是相对 Host 的工作目录

`path.resolve(settings.ledger)` 相对的是 Host 进程的 cwd（通常是家目录），不是存储库根。
配置里写绝对路径是安全形式。文档已按「路径」描述；这里记一笔，避免有人以为它相对存储库。

### O3 截图里其余部分与代码一致（复核结论，非缺陷）

逐项核对过：采集 146 + 654 = 800；反思 2 + 4 = 6；闸门 2 + 3 + 2 = 7，且 2/7 = 28.6%；
「条形表示占比，不是绝对数量」与下限三行（队列 2026-12-03 起、批次 2026-12-08 起、使用
2026-12-08 起）都在；空状态卡与下一步 `--scope user` 都在；「团队账本」区块的
「这是另一份文档……从不加进上面的数字里」也出现了。

### O4 仍然没有验证的部分

颜色对比、间距、条的色序、LED/折叠动画、窄屏换行：这些只有真实浏览器能看，而这次拿到的是一张
静态截图。下一次仍然需要人肉看一遍（清单在 `nebis-panel-redesign.zh-CN.md` §十一.4）。

## 五、复核过、确认没有问题的

- **两处 HTML 工件都不吃注入**：`report-html.mjs` 与 `ledger/src/render-html.mjs` 里所有插入
  DOM 的文本都过了 `esc()`（其余插值是数字或布尔）；截图对应的面板侧则是 React 文本子节点。
- **判定顺序只有一份**：`accept`、`report`、`explain` 都调 `judgeProposal`；静态测试禁止
  `report.mjs` 自己调 `classify` / `passesGate` / `skillFence`，也禁止 `accept` 在判定之外另起一套。
- **契约没有第二份清单**：`report --write` 的契约从 `report` 派生（required / allowed / probes 各自
  继承再加一项），`written` 的形状由探针钉住。
- **`report --write` 的落点**：写进存储库的 `reports/`，而 `reports/` 本来就在 store 的 `.gitignore`
  模板里（`MACHINE_LOCAL_IGNORE`），所以项目级存储库不会把「一页纸」提交进去；`gc` 按
  `REPORT_RETENTION_DAYS` 清理，且是唯一删它的东西（有测试）。
- **团队路由的三类失败**（读不到 / 不是 JSON / 不是 `nebis.ledger`）都返回一句话而不是 0；
  「没配置」返回的是正常回答（`configured: false`），不是错误。

## 六、这一轮怎么验

```bash
npm test                     # 626 项，全绿
```

新增/改动：`panel` 64 项（含判定徽章不可换行、人写的理由不再带 `manual`）、`ledger cli` 20 项
（含 `--in` 与 `--out` 同名被拒、`th.num` 的对齐规则）、`report` 37 项（含中文页面的标签、人的
理由优先、页头不带存储库路径；`vetoOfProposal` 去掉 `home` 后不变）。
反向变异逐个变红（去掉 `nowrap`、去掉同名守卫、恢复 `manual`、把英文标签塞回中文页、
把人写的理由换成 `manual`、把存储库路径放回页头）。

浏览器验证的做法（可复现）：`nebis report --json` 或 `.tmp/design/render-preview.mjs` 生成 HTML，
`"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --screenshot=<png>
--window-size=1440,1560 file://<html>`，再读图。截图不入库（`.tmp/` 被忽略）。
