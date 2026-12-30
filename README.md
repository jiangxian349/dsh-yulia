# Yulia 订阅

一个 DeepSeek Harness 桌面插件，提供 ChatGPT 和 Antigravity 两个可独立启停的服务。模型调用分别由本机 Codex 和 Antigravity ACP 承接。只需安装一个 `dsh-yulia`，无需同时安装旧版插件。

## 下载安装

在 [GitHub Releases](https://github.com/jiangxian349/dsh-yulia/releases/latest) 的 **Assets** 中下载 `dsh-yulia-版本号.tgz`。Windows x64 安装包内含 Rust 内核，另有同名 `.sha256` 校验文件。GitHub 自动生成的 Source code 压缩包仅包含源码。

在 PowerShell 中可用 `Get-FileHash .\dsh-yulia-1.0.1.tgz -Algorithm SHA256` 计算摘要，与校验文件中的第一项核对。

## 使用

1. 从两个独立插件迁移时，先等进行中的对话、工具和诊断结束。停用 `dsh-gpt-yulia` 与 `dsh-acp-yulia`，避免重复注册模型和接口。
2. 在 DSH 的插件管理里添加合并版并启用，通过热重载应用变更。
3. 打开 **设置 → Yulia 订阅**，选择 ChatGPT 或 Antigravity。右上角开关只控制当前标签。切换标签只切换设置页，切换模型仍在 DSH 的模型选择器中完成。
4. 分别使用本机的 `codex login` 和 `agy login` 登录。可以只用一边。展开「模型列表」选择显示的模型，展开「代理与节点优先级」选择线路。每个标签可独立导出诊断日志。

输入框的额度会跟随当前会话所选的模型。服务已启用只代表适配器已注册，登录、额度和网络状态由对应页面显示。停用服务会从目录移除其模型，重新启用后可继续选择。发消息准备阶段、对话生成和工具回传期间会阻止停用该服务。连续勾选模型时，开关会显示「保存中」，保存完成后自动恢复。切换标签不影响已提交的选择。

### 从两个本地链接迁移

如果桌面版通过本地链接安装了两个旧项目，可从合并版源码根目录运行 `node tools/profile.mjs check` 预检，再运行 `node tools/profile.mjs apply`。脚本会核对两个旧目录链接、更新桌面清单和已有 pnpm 锁文件，并在 `dist/profile-backup/` 保存本机备份。源目录会作为插件安装路径，请不要挪动它。保留备份和两个旧项目即可按需回退。

回退时运行 `node tools/profile.mjs rollback <备份目录名>`。如果后续改过桌面插件清单或锁文件，为避免覆盖更新，脚本会停止。切换和回退均通过 DSH 的配置热重载生效。该脚本只适用于两个独立插件均使用本地绝对链接的桌面配置。

### 配置和兼容

- 保留 `chatgpt-yulia`、`antigravity` 和自定义 ACP 线路的 provider 标识。ACP 线路不能占用 `chatgpt-yulia`。
- ChatGPT 沿用 `~/.dsh/dsh-gpt-yulia.local.json`，Antigravity 沿用 `~/.dsh/antigravity-acp.local.json`。设置中的账号、代理、上下文和模型偏好各自独立。旧接口和日志里的服务标识保留，以兼容已有设置与排错工具。
- 只有两个开关保存在 `~/.dsh/dsh-yulia.local.json`。默认两边均启用。该文件也可通过 `DSH_YULIA_LOCAL_FILE` 指定。首次启动仅启用 ChatGPT 时可提前写入以下内容。

```json
{ "enabled": { "gpt": true, "acp": false } }
```

配置损坏时保留原文件与账号。修正 ACP 线路配置后，可在对应标签点「重试加载」。若损坏的是合并版的开关文件，请修正后热重载插件。等待 DSH 服务时会自动重读状态。切换耗时较长时也可以点「刷新状态」。插件沿用 DSH 的上下文、工具调用与历史记录机制，模型服务自身的额度和实际可用上下文仍受相应服务约束。

## 开发

此目录是可独立构建的插件。根目录只有一个 DSH 声明、Cordis 入口和前端入口。两个适配器共用一个 Rust 内核、一套消息分帧和代理解析逻辑、模型筛选、配置锁和前端插槽。开发目录中的两个私有清单只用于运行回归测试，分发包不包含它们。

- 使用 Node.js 22.12 或更高版本开发。运行 `npm ci --prefix tools/bundle` 安装前端构建依赖。修改 `ui/` 后运行 `npm run build:client`，用 `npm run check:client` 检查生成文件。
- 运行 `npm test` 执行集成与两个适配器的测试。真实账号测试不在默认测试内。推荐使用隔离的临时主目录运行。
- 运行 `npm run test:rust` 和 `npm run build:rust` 测试和构建统一的本地内核。需要支持 Rust 2024 的稳定版工具链及对应平台的链接器。正常运行按平台自动加载校验过的二进制，缺少时可使用 JS 实现。可用 `DSH_YULIA_ENGINE=js` 或 `rust` 强制选择。
- 执行 `npm run pack:rust` 构建本机平台安装包和校验文件，输出到 `dist/packages/`。打包需要 npm、tar 和完整的 Rust 标准库许可文档。只收集一份已选中的内核、运行文件、示例和许可，执行解包比对。
- Windows 环境下，`pwsh -File tools/perf/host.ps1 -Engine auto -Repeat 2` 从桌面应用读取宿主库，使用隔离目录与模拟模型进程测试。可用 `-Package` 指定解包目录、`-Asar` 指定 app.asar。
- 前端离线测试先运行 `npm ci --prefix tools/perf` 并设置 `DSH_ASAR`、`TEST_CHROMIUM` 为本机应用包和测试浏览器的绝对路径，再执行 `npm run test:ui`。用模拟数据检查标签、模型筛选、窄屏布局、键盘导航和额度位置。

## 上游项目

Yulia 订阅由以下两个插件合并而来。

- [jiangxian349/dsh-gpt-yulia](https://github.com/jiangxian349/dsh-gpt-yulia) 提供 ChatGPT 与本机 Codex 的接入。
- [jiangxian349/dsh-acp-yulia](https://github.com/jiangxian349/dsh-acp-yulia) 提供 Antigravity ACP 的接入。

## 许可

遵循 MIT 许可，见 [LICENSE](LICENSE)。原生构建的第三方许可随内核分发。
