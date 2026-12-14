<p align="center"><img src="apps/web/public/icon-192.png" width="88" alt="相拥的两只猫"></p>

<h1 align="center">南风知意</h1>
<p align="center">两个人的聊天、相册、时光簿和信箱</p>
<p align="center"><a href="https://github.com/lijiayang99/nanfeng-zhiyi-public/releases/latest">下载发布版</a> · MIT · 欢迎共建 · React / TypeScript / Node.js</p>

<p align="center"><a href="https://github.com/lijiayang99/nanfeng-zhiyi-public/actions/workflows/ci.yml"><img src="https://github.com/lijiayang99/nanfeng-zhiyi-public/actions/workflows/ci.yml/badge.svg?branch=main" alt="主分支自动测试"></a></p>

在聊天里约一次湖边散步，把晚霞放进相册，再给未来的两个人写一封信。这个仓库保留了一套可在本机运行的双人网页应用。所有截图来自合成测试，演示账号在你的电脑上生成。

<p align="center">
  <img src="docs/images/chat.png" width="31%" alt="小橙和小白聊起晚霞，引用消息约定周末散步">
  <img src="docs/images/album.png" width="31%" alt="主动上传到双人相册的插画">
  <img src="docs/images/moments.png" width="31%" alt="时光簿中的公历和农历纪念日">
</p>

[本地运行](#本地运行) · [小灯与 AI 陪伴](docs/LAMP.md) · [设计与数据](docs/ARCHITECTURE.md) · [配置与测试](docs/DEVELOPMENT.md) · [已知限制](SECURITY.md) · [发布说明](CHANGELOG.md) · [English](README.en.md)

## 小灯值班 · AI 辅助陪伴

有些事情想趁着此刻分享，哪怕对方暂时没空回。小灯让你提前留一句话，也让对方可以选择等你本人回来再聊。

> **小橙**　第一枝腊梅开了，好香呀。
>
> **小白的小灯 · 自动回复**　我在忙，晚点回来听你慢慢说。

这是小白预先写好的值班留言。**默认演示不调用大模型。** 接入自己的模型后，小灯可以根据本次文字、设置的称呼、可选语气摘要和明确勾选的相关回忆，生成简短回应。两种回复都标有「小灯值班 · 自动回复」，不代表本人已读或作出承诺。

- **谁在值班？** 电话左侧的灯可手动切换自己的值班状态。所有设备连续离线满 3 分钟会自动亮灯，重新上线就关灯。亮灯之前的消息不会补回。
- **只想等本人回？** 对方离线或亮灯时，发送前选「只给TA留言」，本次消息跳过自动回复和语气统计。要让两盏灯都休息，进入「更多 → 小灯值班 → 暂停双方小灯」。
- **哪些内容会发给模型？** 普通消息默认允许回复。接入模型前请先和对方确认数据范围。内置适配器只提交本次文字和上面列出的个性化信息，不附带整段聊天、图片或语音。

[看图体验小灯](docs/LAMP.md#两个人怎么用) · [了解隐私与记忆](docs/LAMP.md#谁能看到什么) · [接入自己的模型](docs/LAMP.md#开发者接入)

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
| 小灯值班 | 预设留言、单次跳过、双方暂停和可选 AI 辅助回复 |
| 可选集成 | 代码含通话、通知、语音转写和短片接口，部分需要独立服务或设备权限。默认演示没有连接托管模型、语音工作机或中转服务器。 |

## 一起维护

遇到问题可以[提问或提出改进](https://github.com/lijiayang99/nanfeng-zhiyi-public/issues/new/choose)。欢迎通过 [Fork](https://github.com/lijiayang99/nanfeng-zhiyi-public/fork) 提交代码、测试和文档。先看[贡献指南](CONTRIBUTING.md)和[协作规范](CODE_OF_CONDUCT.md)。发现安全问题时请[私密报告](https://github.com/lijiayang99/nanfeng-zhiyi-public/security/advisories/new)，不要在公开页面贴出私人对话、账号或服务器日志。

主分支持续接收贡献，已发布的版本可从 [Releases](https://github.com/lijiayang99/nanfeng-zhiyi-public/releases) 下载。仓库采用 [MIT 许可](LICENSE)，依赖项另见[第三方声明](THIRD_PARTY_NOTICES.md)。项目不提供在线账号、托管服务或生产环境配置。
