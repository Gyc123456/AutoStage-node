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

启动后可访问[服务状态](http://127.0.0.1:4173/api/status)。通过 `AUTOSTAGE_PORT` 修改端口时，前端也要设置相同的值。运行记录默认保存在仓库上一级的 `.autostage/`，可以用 `AUTOSTAGE_STORAGE` 指定其他位置。

如需同时启动前后端，请把两个仓库克隆为同级目录 `AutoStage-web/` 和 `AutoStage-node/`，分别安装依赖并安装 Chromium。随后在前端目录运行 `npm run local`，打开[本机工作台](http://127.0.0.1:5176/)。该命令会自行启动后端。

## 测试

在本仓库根目录运行 `node --test`。运行 `npm run test:login` 可用本地模拟页面验证登录态复用。

两个仓库各自包含一份 `shared/`。修改探索规则或报告展示逻辑时，请同步更新两边对应的文件。
