<p align="center"><img src="apps/web/public/icon-192.png" width="88" alt="相拥的两只猫"></p>

<h1 align="center">南风知意</h1>
<p align="center">两个人的聊天、相册、时光簿和信箱</p>
<p align="center"><strong>v0.6.32-public.1</strong> · MIT · 只读归档 · React / TypeScript / Node.js</p>

在聊天里约一次湖边散步，把晚霞放进相册，再给未来的两个人写一封信。这个仓库保留了一套可在本机运行的双人网页应用。所有截图来自合成测试，演示账号在你的电脑上生成。

<p align="center">
  <img src="docs/images/chat.png" width="31%" alt="小橙和小白聊起晚霞，引用消息约定周末散步">
  <img src="docs/images/album.png" width="31%" alt="主动上传到双人相册的插画">
  <img src="docs/images/moments.png" width="31%" alt="时光簿中的公历和农历纪念日">
</p>

[本地运行](#本地运行) · [设计与数据](docs/ARCHITECTURE.md) · [配置与测试](docs/DEVELOPMENT.md) · [已知限制](SECURITY.md) · [发布说明](CHANGELOG.md) · [English](README.en.md)

## 本地运行

建议使用 Linux、Node.js 24 LTS 和 npm。验证环境为 Node.js 24.22.2、npm 11.19.1。无需另装 PostgreSQL，也不需要 AI 密钥。

```sh
git clone https://github.com/lijiayang99/nanfeng-zhiyi-public.git
cd nanfeng-zhiyi-public
npm ci --ignore-scripts
npm run build
npm start
```

1. 在当前电脑打开 [http://127.0.0.1:4173](http://127.0.0.1:4173)。初次启动时终端会显示 `demo-a`、`demo-b` 和各自的随机密码。请保管好，避免截图或录屏。
2. 使用普通窗口和无痕窗口分别登录。两个普通标签页通常共用登录状态。
3. 试着发送一段文字，另一端引用回复。点左上角头像进入双人空间，上传一张测试图，或添加一个纪念日。
4. 用 Ctrl+C 停止。回到同一目录再运行 `npm start` 会保留历史。首次密码不会再次打印。

> **仅用于本地演示和代码研究。** 固定两个成员，共用一个房间。服务端能读取消息及附件，没有提供端到端加密。请用虚构数据，避免直接对公网开放。数据存放位置、退出时的注意事项和复用建议见 [安全说明](SECURITY.md)。

## 可以探索什么

| 功能 | 体验与限制 |
|---|---|
| 聊天 | 实时消息、引用、收藏、撤回、已读状态、搜索定位、图片粘贴与批量发送 |
| 相册 | 聊天图片与相册分开管理，支持自建相册、排序、照片背面的故事 |
| 时光簿 | 纪念日与农历、共同回忆、双方视角、心愿 |
| 信箱与日常 | 定时信、今日状态、共同珍藏和心意动画 |
| 界面 | 适配手机和电脑，包含字体、主题、头像、壁纸与主屏幕图标 |
| 可选集成 | 代码含通话、AI、通知、语音转写和短片接口，部分需要独立服务或设备权限。默认演示没有连接托管模型、语音工作机或中转服务器。 |

这是一个冻结版本。欢迎按 [MIT 许可](LICENSE) 自行派生和改造。请阅读 [派生指南](CONTRIBUTING.md) 与 [第三方依赖](THIRD_PARTY_NOTICES.md)。仓库不提供在线账号、代管服务、更新承诺或生产环境配置。
