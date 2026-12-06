# NOTICE

本插件为非官方第三方接入，所有商标（百度、DuMate、搭子等）归其权利人所有，与百度无任何关联。

`vendor/device_info.node` 为百度 DuMate 桌面客户端安装包中的设备指纹模块（PE 资源提取，
SHA256 见 `vendor/SHA256SUMS.txt`），仅用于计算与该客户端一致的设备 ID；随包原样分发，未做修改。

`src/browser-login.mjs` 的浏览器发现与 CDP 操作基于 Node.js 内置能力（`node:net`、`WebSocket`）实现。
