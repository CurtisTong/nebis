# 代码评审 · 2026-12-11：面板的第一次「看得见」

> 评审对象：commit `ce0374f`（`feat(loop): the loop as one page, one artifact, and one team account`），
> 以及它渲染出来的真实页面（用户提供的截图，2317×1809，中文界面、深色主题）。
>
> 方法：先读代码，再对着截图逐项核对。**这是本项目第一次拿到真实浏览器里的渲染**——之前所有
> 关于「页面长什么样」的判断都只能对着静态 HTML 和 CSS 级联规则推断，并且每一轮都标注为未验证。
> 这次截图暴露出来的一处问题，正好落在那个盲区里。
>
> 结论：6 处缺陷，全部已修并有测试或变异钉住；4 处记为观察项，未改（理由写在下面）。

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

## 三、观察项（未改）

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

## 四、复核过、确认没有问题的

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

## 五、这一轮怎么验

```bash
npm test                     # 626 项，全绿
```

新增/改动：`panel` 64 项（含判定徽章不可换行、人写的理由不再带 `manual`）、`ledger cli` 20 项
（含 `--in` 与 `--out` 同名被拒）、`report` 37 项（`vetoOfProposal` 去掉 `home` 后不变）。
反向变异 3 项（去掉 `nowrap`、去掉同名守卫、恢复 `manual`）逐个变红。
