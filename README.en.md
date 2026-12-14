# Nanfeng Zhiyi

[中文](README.md) · [MIT](LICENSE) · [Security and limitations](SECURITY.md)

A **two-person demo** for exploring real-time chat, a shared photo album, two perspectives on one memory, anniversaries and scheduled letters. We welcome [issues](https://github.com/lijiayang99/nanfeng-zhiyi-public/issues/new/choose) and pull requests from forks. There is no hosted service or public demo account.

## Quick start

Use Linux with Node.js 24 LTS and npm. PGlite runs in the server process.

```sh
git clone https://github.com/lijiayang99/nanfeng-zhiyi-public.git
cd nanfeng-zhiyi-public
npm ci --ignore-scripts
npm run build
npm start
```

Open [the local demo](http://127.0.0.1:4173) in two separate browser profiles. On first start the terminal shows random passwords for `demo-a` and `demo-b`. Sign in as one user per profile. Keep terminal output private. Ctrl+C stops the server. Starting again in the same working directory reuses the data in `data/`.

The interface is in Chinese. Use synthetic content only. Messages and files are readable by the server. This demo does not implement end-to-end encryption. Avoid exposing it to the public Internet. Hosted AI, speech processing, media workers, relay infrastructure and production credentials are not included. Screenshots in the [Chinese guide](README.md) use test fixtures.

## Contribute

Read the [contribution guide](CONTRIBUTING.md) and [community guidelines](CODE_OF_CONDUCT.md). Fork the project, branch from the latest upstream main and submit a focused PR with synthetic examples. Run `npm run verify` before submitting code. The CI job also checks chat between two browser sessions. Please [report security concerns privately](https://github.com/lijiayang99/nanfeng-zhiyi-public/security/advisories/new). Never post real conversations, sign-in details, private files or server logs.

For more detail, see [architecture](docs/ARCHITECTURE.md), [development](docs/DEVELOPMENT.md), [known limitations](SECURITY.md) and [third-party licenses](THIRD_PARTY_NOTICES.md).
