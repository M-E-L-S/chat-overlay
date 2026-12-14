# 本地加固整合版

双击 `out/LAPLACE Chat Overlay-win32-x64/chat-overlay.exe` 即可。
请保留整个目录，不能只移动 exe；官方桥接器在 `resources/bridge` 中。

## 首次连接网页

1. 首次启动会打开官方网页。在网页的房间选择器选房，然后点击“打开控制台”。
2. 打开悬浮窗的 **Settings → Server Settings**，查看桥接地址并复制连接令牌。
3. 在网页控制台的 **Event Bridge 集成**里，主机地址填 `127.0.0.1`，也可保留默认的 `localhost`。端口以悬浮窗显示的值为准，密码填刚复制的令牌。
4. 下次启动会在后台恢复上次使用的控制台。在 Server Settings 点击“打开官方控制台”可重新显示，换房时选择控制台窗口的 **直播间 → 选择直播间**。

网页侧必须从 `https://chat.laplace.live` 发起桥接连接。其他网页、HTTP 官网地址、仿冒子域名均会被入口拒绝。浏览器若询问访问本地网络，请仅对该官方网站按需授权，无需关闭整个浏览器的安全设置。

Allowed Rooms 仍是原有的直播间 ID 过滤，可留空；它与网页 Origin 检查是两件事。

## 一次启动的具体含义

一个入口自动启动悬浮窗、官方网页和后台官方桥接器。关闭控制台窗口会隐藏网页，直播事件可继续转发。关闭悬浮窗会一并关闭网页和桥接器。官方网页的会话分开保存，上次使用的控制台链接在本地加密保存。

入口绑定 `127.0.0.1`，优先使用 `9696`。该端口被占用或被系统保留时，操作系统会分配一个可用端口。悬浮窗自动连接实际端口。若重启后地址变化，请在网页的桥接设置里更新为悬浮窗显示的地址。

入口检查 Host、随机独立令牌、网页 Origin 和生产者角色。官方桥接器由悬浮窗启动在另一个随机回环端口，并使用独立的私有令牌。

桥接器意外退出时会提示并关闭 overlay，重新打开即可。如果整个 overlay 进程被强制结束或系统崩溃，常规退出清理无法保证执行；可在任务管理器结束遗留的 `leb-server-windows-x64.exe`。

## 本地安全修改

- 移除自动更新及安装器启动钩子；不从作者后续版本自动替换本地构建。
- 后台桥接器固定官方 `0.3.21`，每次启动核对 SHA-256；没有下载器或更新器。
- 随机令牌在 Windows 上用 Electron safeStorage/DPAPI 加密保存，不写 localStorage；不打印令牌或完整弹幕日志。
- Electron 沙箱、上下文隔离、IPC 发送者与参数检查；拒绝新窗口、导航、webview、权限请求和下载。
- CSP 禁止外部脚本、对象、嵌入页面和 worker。桥接连接固定回环入口；图片/字体允许 B 站及 LAPLACE 的 HTTPS CDN（hdslb.com、biliimg.com、bilibili.com、laplace.live 及其子域名），以及本地 data/blob 图片。自定义 CSS 的普通样式保持可用，从其他域名加载外部资源会被阻止。
- 对畸形、过深或异常巨大的事件做运行时校验；单条渲染异常不会拖垮整个列表。合法消息不截断、不改文案或配色。

透明背景、置顶、鼠标穿透、字号、礼物/表情与既有布局未作重设计。服务设置的本机地址与令牌由程序管理，因此在整合模式下只读；网页令牌可用按钮复制。

Origin 只限制浏览器来源，本机程序仍可以伪造 Origin。入口保留连接数与握手超时限制，但不会改写官方桥接器的 WebSocket 协议；它不是抵御已获授权恶意官方网页的隔离环境。

## 存储位置

- 新工具/官方桥接器：本项目 `resources/bridge/leb-server-windows-x64.exe`。
- Electron 下载缓存：`D:\codes\Web\LaplaceChat\.cache\electron`；开发运行时解压在本项目 `node_modules/electron/dist`。
- 成品目录：本项目 `out/LAPLACE Chat Overlay-win32-x64`。
- 实际使用的数据、加密令牌及日志：成品 exe 同目录下的 `runtime`。
- 开发检查的 profile：`D:\codes\Web\LaplaceChat\runtime`；检查截图和报告：本项目 `.cache/qa`。
- 既有 pnpm 沿用默认全局缓存，不新装 Go、Bun、Docker 或 Visual Studio。

官方桥接器 SHA-256：`f312bc92ff9988a6753a2d53745baea8af9dce9c17f4f94b105892ab98594ab1`。
下载时验证 Windows Authenticode 状态为 Valid，签名者为 Sparanoid, Inc.。
Electron 45.6.2 Windows x64 包 SHA-256：`0aa6bf239dec143cff672ff7e86ff8c1d4ff27b6539f604758d0607403905290`，与官方 Electron npm 包内置校验表一致。
本地修改后的 overlay 没有作者的代码签名；桥接器仍为未修改的官方已签名程序。

## 构建及验证

已有 Node.js 24 / pnpm：

```powershell
pnpm install --frozen-lockfile --ignore-scripts
pnpm bridge:prepare
# 首次准备 Electron 时设置 electron_config_cache 指向上述缓存，然后执行：
node node_modules/electron/install.js
node node_modules/typescript/bin/tsc --noEmit
pnpm lint
pnpm test:security
$env:NODE_ENV = 'production'
pnpm package
```

依赖安装禁用生命周期脚本，仅显式执行已审阅的 Electron 安装器。包内预置校验表必须保留，不启用“使用镜像提供的新校验值”的选项。不要直接运行原仓库的 `make` 或发布任务。

真实桌面 smoke 检查使用开发 Electron 加载已构建的主进程/renderer，注入原项目的 29 条预览事件并检查设置、IPC、CSP、置顶与穿透切换；测试脚本不会被打进生产 ASAR。没有代替用户登录或操作真实直播间。
