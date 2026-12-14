# 从一条消息看系统

[首页](../README.md) · [本地开发](DEVELOPMENT.md) · [安全边界](../SECURITY.md)

这是一套单房间的双人应用。客户端使用 React，服务端由 Node.js 提供静态资源、HTTP 接口与实时连接，数据保存在服务端进程内的 PGlite 和本机媒体目录中。

```mermaid
flowchart LR
    A["浏览器 A"] <-->|HTTP 和 WebSocket| S["Node.js 服务端"]
    B["浏览器 B"] <-->|HTTP 和 WebSocket| S
    S --> D["PGlite"]
    S --> M["本地媒体目录"]
    S -.按配置启用.-> X["AI、语音和媒体处理适配器"]
```

## 阅读顺序

| 问题 | 源码入口 |
|---|---|
| 页面怎样启动、切换和返回 | [应用外壳](../apps/web/ApplicationShell.tsx) · [导航](../apps/web/navigation) · [业务页](../apps/web/pages) |
| 消息怎样进入发送队列 | [输入区](../apps/web/composer) · [投递](../apps/web/application/useDelivery.ts) |
| 接口约定在哪里 | [共享协议](../packages/contracts) · [前端请求](../apps/web/api.ts) |
| 服务端怎样处理登录和发送 | [本地入口](../apps/server/main.ts) · [HTTP 服务](../apps/server/http.ts) · [路由](../apps/server/routes) |
| 消息如何保存和同步 | [存储](../apps/server/store.ts) · [数据模块](../apps/server/persistence) · [实时连接](../apps/server/realtime.ts) |
| 如何验证多端交互 | [浏览器场景](../tests/e2e) · [合成测试环境](../tests/helpers.ts) |

## 发送与恢复

1. 页面接收输入，为发送操作分配客户端消息标识。媒体先上传，再使用附件标识发送消息。
2. 服务端检查登录状态并持久化消息。客户端以回执和实时事件核对结果，同一操作重试时复用标识。
3. 两个成员可以同时有多个浏览器连接。断线后客户端重新拉取状态并补齐视图。文字待发、媒体上传、已读状态各有独立处理路径。
4. 相册与聊天的写入入口分开。相册排序和移除只针对相册操作。消息撤回、解除引用和物理文件清理也有各自的处理时机。

## 数据位置与边界

| 位置 | 内容 |
|---|---|
| `data/demo/` | 本机演示数据库，包含成员、会话、消息与业务记录 |
| `data/media/` | 服务端保存的媒体文件 |
| `data/tls/` | 可选开发证书及私钥 |
| 浏览器 | 会话 Cookie、外观偏好及部分待发状态 |
| `dist/` | 本地构建生成的静态文件 |

不要把运行目录提交到版本库。需要保留测试数据时先停止写入，再将同一时间点的数据库与媒体一起保存在私密位置。不要拿单个数据库目录覆盖其它实例。

## 模块边界

`apps/server/main.ts` 是本地演示入口。`apps/server/cloud.ts` 仅供阅读另一种服务组合方式，依赖外部运行目录、证书、进程和权限设置。公开包未附带相应部署环境。`infra/` 只保留部分本地测试依赖的工具。若需要自行实现可选服务，请从协议和对应测试开始。
