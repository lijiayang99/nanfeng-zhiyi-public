# Nanfeng Zhiyi

[中文](README.md) · [MIT](LICENSE) · [Security and limitations](SECURITY.md)

A **two-person demo** for exploring real-time chat, a shared photo album, two perspectives on one memory, anniversaries and scheduled letters. This is a read-only source archive. There is no hosted service or public demo account.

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

For a self-maintained fork, see [architecture](docs/ARCHITECTURE.md), [development](docs/DEVELOPMENT.md), [known limitations](SECURITY.md) and [third-party licenses](THIRD_PARTY_NOTICES.md).
