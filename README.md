# AutoStage 后端

Node.js 服务负责导入需求、生成测试用例、执行 Playwright 测试和导出报告。完整使用说明见 [AutoStage 前端](https://github.com/Gyc123456/AutoStage-web#readme)。

## 本机启动

需要 Node.js 22 或更新版本。在本仓库根目录运行以下命令。

~~~powershell
npm ci
npm run browser:install
$env:AUTOSTAGE_HOST = '127.0.0.1'
npm start
~~~

## 对话与探索

新版工作台通过 `contextualConversation` 能力标记识别上下文判断。工作台向 `/api/conversation` 统一发送 `mode: "auto"`，包括从报告发起的追问和复测。接口为旧客户端保留 `chat`、`target` 和 `deep` 参数。明确的只读要求和单独的 R 编号直接答疑。其他意图由模型根据当前消息、最近对话、已引用规则和报告摘要判断。执行请求必须引用当前用户原话，无法确认时先澄清。只读问答返回答复、用量和引用，独立保存在工作区的 conversations 目录，不创建 run，也不调用登录恢复或浏览器。引用的历史记录必须来自当前对话和站点。

已完成的探索报告通过 `POST /api/runs/{id}/reviews` 复核单条疑似问题。请求传入从零开始的 `findingIndex`、该条历史判定数 `revision`、`status`（`passed` 或 `restore`）和可选备注 `reason`。每次以追加方式保存到运行目录中的 `manual-reviews.json`。读取时合并到当前报告，原始运行记录和截图保持不变。相同规则编号的多次复测分别判定。

探索由模型返回 `finish` 自主结束。每轮默认 60 分钟，可设置 `durationMinutes` 与 `tokenLimit`，后者包含输入、输出和重试。缺少 usage 时用文本估算。连续五次无进展会提示重新规划，再连续五次仍无进展则保留证据并结束。历史报告中的步数上限仅用于展示。

## 执行诊断与用例审查

`finding-explanation.mjs` 结合当次操作、页面快照和核对记录，给摘要及报告补充面向业务人员的说明。时间统计只针对快照中连续的表格文本。它不会按控件个数推算行数，也不会把相同时间直接判为业务数据重复。

`live-actions.mjs` 为执行面板生成当前操作和目的，最近 4 条操作在接管会话内保留。`exploration-modules.mjs` 按发现引用的证据步骤确定页面模块。读取历史报告时从快照还原模块，原始摘要和已存档文件不变。

参考 [TestZeus Hercules](https://github.com/test-zeus-ai/testzeus-hercules) 的交互测试思路，功能由现有 Node.js、Playwright 和 React 实现，无需安装 Hercules 或 Python。配合更新后的 AutoStage-web 使用。

- `diagnostics.mjs` 在页面采集、文档执行和对话探索时收集网络与页面异常。只记录请求方法、处理过的地址、状态、耗时和步骤等元数据。每次运行最多保留 60 组，优先保留异常。诊断不会修改请求放行规则。原报告中的截图、业务观察及脚本仍可能包含敏感数据。
- `live.mjs` 和 `run-page.mjs` 管理本机窗口与临时画面。浏览器使用会话级标识访问控制接口，文档执行进程通过本机临时端口回传进度。画面按需采集，不写入报告。首次页面操作前暂停，每轮累计最多 10 分钟。接管期间不得输入需要提交给模型的业务信息以外的敏感内容，登录凭证只在独立登录或验证页输入。
- `audit.mjs` 检查草稿、预期编号与断言以及对话规则证据。每个非空中文预期在本用例内从 1 编号，断言的 `expectation` 指向该编号。缺少对应断言的成功执行转为待判定，上传脚本沿用原判定逻辑。
- `draft-review.mjs` 按用户选择的需求范围调用模型。建议须能在原文找到引用并带有预期，采纳后生成新草稿。超长需求每段 18,000 字符，上下段保留 300 字符衔接。较大用例集按文本相关度选择最多 32,000 字符，界面会标注实际比对数量。

运行 `node --test` 和 `npm run test:login` 验证行为。两仓库的联调方式见前端 README。

启动后可访问[服务状态](http://127.0.0.1:4173/api/status)。通过 `AUTOSTAGE_PORT` 修改端口时，前端也要设置相同的值。运行记录默认保存在仓库上一级的 `.autostage/`，可以用 `AUTOSTAGE_STORAGE` 指定其他位置。

如需同时启动前后端，请把两个仓库克隆为同级目录 `AutoStage-web/` 和 `AutoStage-node/`，分别安装依赖并安装 Chromium。随后在前端目录运行 `npm run local`，打开[本机工作台](http://127.0.0.1:5176/)。该命令会自行启动后端。

## 测试

在本仓库根目录运行 `node --test`。运行 `npm run test:login` 可用本地模拟页面验证登录态复用。

两个仓库各自包含一份 `shared/`。修改探索规则或报告展示逻辑时，请同步更新两边对应的文件。
