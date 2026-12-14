# 本地开发与测试

[首页](../README.md) · [架构](ARCHITECTURE.md) · [安全边界](../SECURITY.md)

## 启动与排查

在仓库根目录按首页运行。建议 Node.js 24 的较新维护版，使用支持 TypeScript 类型擦除和 `import.meta.main` 的运行时。服务端直接执行 TypeScript，Vite 构建前端。修改客户端后重新构建并重启服务端，刷新页面读取新资源。

| 现象 | 检查方法 |
|---|---|
| 页面无法打开 | 检查是否完成构建、端口 4173 是否空闲、终端是否在仓库根目录 |
| 两个窗口变成同一身份 | 改用两个独立浏览器配置，或一个普通窗口加一个无痕窗口 |
| 再次启动未打印密码 | 这是已初始化的实例。需要全新演示时，使用另外一个干净的源码目录，不要覆盖已有数据 |
| 浏览器用例找不到可执行文件 | 在同一目录执行 `npm run test:e2e:install`，或把 `CHROME_PATH` 指向兼容的 Chromium |
| 语音、通知或通话不可用 | 检查浏览器权限、安全上下文、网络可达性和对应服务。合成音视频通过不等于真机可用 |

## 命令与前置条件

建议用 Linux 运行完整套件。安装 Node.js 24、npm、Bash、Python 3、OpenSSL 和 rsync。部分视频测试还使用系统 FFmpeg、ffprobe 和 Linux 进程接口。浏览器测试需要 Chromium 及相应系统库。测试会用本机回环地址和临时目录，不要指向已有数据库。

```sh
npm ci --ignore-scripts
npm run verify
npm run test:e2e:install
npm run test:e2e
npm run test:clips
```

- `verify` 执行类型检查、前端构建、基础测试。也可以单独执行 `npm run typecheck`、`npm run build`、`npm test`。
- `test:e2e:install` 下载 Playwright Chromium 无头浏览器。`test:e2e` 重建前端后运行浏览器场景。
- `test:clips` 执行短片相关套件。要包含额外的链路场景，在 Bash 中运行 `node --test --test-concurrency=1 tests/*scenario.ts`。
- 已构建时，单独执行 `node --test tests/e2e/chat.scenario.ts` 可以快速检查双端聊天。
- 需要重现首页插图时，在空的临时目录中保存演示截图。设置 `NF_SHOTS` 为该目录的绝对路径，执行 `node --test tests/e2e/warmth.scenario.ts`。仅选用合成场景，发布前逐张检查。

## 可选配置

| 项目 | 用途与默认行为 |
|---|---|
| `npm run tls:dev` | 生成开发自签名证书。之后启动可能在所有网络接口开启 HTTPS，仅供受控网络测试 |
| `R2_HTTPS_PORT` | HTTPS 端口默认 4174，需要证书。设为 0 时本地入口不启动 HTTPS |
| `R2_ICE_SERVERS` | 可选 ICE 服务数组，按 [本地入口](../apps/server/main.ts) 中的解析规则传入。不要把长期凭据提交或下发 |
| `NF_PUSH_SUBJECT` | 推送签名主体，示例为保留域名。自行接入推送时使用运营方的有效联系方式 |
| `NF_SMALL_DB` | 设为 1 可使用较小的 PGlite 缓冲区配置 |

小灯在本地默认使用预设留言。要在自己的副本中接入生成服务，参阅[模型接入示例与离线验证](LAMP.md#开发者接入)。

配置通过进程环境传入。开箱演示无需任何账号密钥。模型、转写、短片工作进程需要自行实现受控接入。本地启动不会自动对接这些服务。

## GitHub 持续集成

[CI 工作流](../.github/workflows/ci.yml) 在面向 main 的 PR 和 main 的每次更新上运行，也可由维护者在 Actions 中手动触发。检查名为 `Verify public demo`。工作流在 GitHub 托管的 Ubuntu 上运行，只读访问仓库内容，不使用部署凭据。不会把代码部署到应用服务器。

本地复现这项检查可依次执行以下命令。较慢的完整浏览器和短片场景仍可单独运行。涉及媒体、通话或跨端状态的改动，请在 PR 中说明额外测试结果。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run verify
npm run test:e2e:install
node --test tests/e2e/chat.scenario.ts
```
