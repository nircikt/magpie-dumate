# NOTICE — 第三方归属与来源说明

本仓库是 [MYCF711/magpie-dumate-plus](https://github.com/MYCF711/magpie-dumate-plus)（MIT）的**重构版**。
协议研究、抓包结论与设备指纹算法来自上游仓库及其作者的工作；本仓库重写了代码组织、登录收尾、
凭据自持与恢复链路，并移除了上游的自动任务/抽奖/风控心跳模块。上游版权与许可保留如下：

- 上游仓库：MYCF711/magpie-dumate-plus，MIT License。

`vendor/device_info.node` 为百度 DuMate 桌面客户端安装包中的官方 N-API 设备指纹模块
（PE 资源提取，SHA256 见 `vendor/SHA256SUMS.txt`）。它仅用于在与官方客户端一致的设备算法下
计算设备 ID；随本仓库原样分发，未做修改。

`src/browser-login.mjs` 的浏览器发现与 CDP 原语参考自 magpie 插件生态中 WPS 灵犀插件
（MIT）的实测实现，经精简重写。

所有商标（百度、DuMate、搭子等）归其权利人所有；本插件为非官方第三方接入，与百度无任何关联。
