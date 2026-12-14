# 参与南风知意

欢迎修正文档、补充测试、改善无障碍体验，或提交一个功能修复。无需申请写入权限。第一次参与可以先从[本地演示](README.md#本地运行)开始，用两个独立浏览器窗口试一次消息引用。

## 选择入口

| 想做的事 | 从这里开始 |
|---|---|
| 问一个使用问题 | [使用与开发提问](https://github.com/lijiayang99/nanfeng-zhiyi-public/issues/new?template=question.yml) |
| 反馈程序错误 | [问题报告](https://github.com/lijiayang99/nanfeng-zhiyi-public/issues/new?template=bug.yml) |
| 讨论新功能或较大改动 | [改进建议](https://github.com/lijiayang99/nanfeng-zhiyi-public/issues/new?template=feature.yml) |
| 提交代码或说明 | [Fork](https://github.com/lijiayang99/nanfeng-zhiyi-public/fork) 并创建 Pull Request |
| 发现漏洞、越权、隐私泄露 | [私密报告](https://github.com/lijiayang99/nanfeng-zhiyi-public/security/advisories/new)，请勿在公开 Issue 或 PR 中描述细节 |

发布前先查阅[已有讨论](https://github.com/lijiayang99/nanfeng-zhiyi-public/issues)。小修正可直接提交 PR。涉及登录、数据格式或新服务时，建议先讨论使用场景、兼容性和退出方案。

## 第一次提交

先在 GitHub 创建个人 Fork。将下面的 YOUR-NAME 替换成自己的 GitHub 用户名。

```sh
git clone https://github.com/YOUR-NAME/nanfeng-zhiyi-public.git
cd nanfeng-zhiyi-public
git remote add upstream https://github.com/lijiayang99/nanfeng-zhiyi-public.git
git fetch upstream
git switch -c docs/quickstart upstream/main
npm ci --ignore-scripts
```

以补充快速开始说明为例，修改文件，核对要公开的内容，再提交。

```sh
git diff -- README.md
git add -- README.md
git diff --cached --check
git diff --cached
git commit -m "docs: 补充本地演示说明"
git push -u origin docs/quickstart
```

回到自己的 Fork，选择 **Contribute → Open pull request**，目标为 `lijiayang99/nanfeng-zhiyi-public` 的 `main`。写清改动理由、验证步骤和未覆盖项。在同一分支继续推送即可更新 PR。合并由维护者决定，提交 PR 不会获得仓库写入权限。

## 验证与审核

- 文档改动请检查相对链接和命令。改动功能时，用合成数据提供复现步骤和回归测试。测试入口见[开发说明](docs/DEVELOPMENT.md)。
- CI 会执行类型检查、构建、Node 测试和双会话浏览器检查。首次从 Fork 提交时可能需要维护者先批准运行。检查通过后仍需处理审阅意见。
- 维护者合并前检查变更范围、测试和兼容性。审阅来自 Fork 的工作流和依赖修改后，再批准运行。不要在带有生产凭据的环境里执行外部代码。
- 需要更新分支时，先执行 `git fetch upstream`，然后在功能分支执行 `git merge upstream/main`，解决冲突、重新测试并推送。请勿强推共享分支。

## 隐私与许可

公开的提交历史、评论、测试输出与图片都可能长期留存。请检查 Git 作者邮箱和每次提交的差异。示例使用自编文字、演示成员和测试媒体。不要上传真实聊天、个人照片、数据库、备份、登录日志、证书、通知地址或密钥。

提交的贡献应当有权按 [MIT](LICENSE) 分发。引入第三方内容时请说明来源和许可，必要时更新[第三方声明](THIRD_PARTY_NOTICES.md)。参与讨论请遵守[协作规范](CODE_OF_CONDUCT.md)。
