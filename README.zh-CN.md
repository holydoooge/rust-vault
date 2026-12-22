<p align="center">
  <img src="src-tauri/icons/128x128.png" width="80" height="80" alt="">
</p>

<h1 align="center">RustVault</h1>

<p align="center">
  <a href="./README.md" lang="en">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  Windows 本地加密文件保险箱，支持在电脑和局域网设备上浏览照片、播放影音、编辑文本。
</p>

<p align="center">
  <a href="https://github.com/holydoooge/rust-vault/releases/latest">下载 Windows 版</a> ·
  <a href="#界面截图">界面截图</a> ·
  <a href="#从源码构建">从源码构建</a> ·
  <a href="#首次使用">首次使用</a> ·
  <a href="#局域网访问">局域网访问</a> ·
  <a href="#开发与测试">开发与测试</a>
</p>

RustVault 把文件保存在你选择的本地目录。导入后，可以直接在应用里看图、听歌、播放视频或修改笔记，无需先把文件导出到磁盘。如果想在手机上继续浏览，可以在桌面端按需开启 HTTPS 服务，用同一局域网下的浏览器访问。

界面支持简体中文、英语和日语。桌面端使用 Rust 和 Tauri 2，浏览器端与桌面端共用 React 和 TypeScript 界面。

**Windows x64** · 前往[最新发布页](https://github.com/holydoooge/rust-vault/releases/latest)，选择安装程序，或将 Windows ZIP 完整解压后运行 `rust-vault-app.exe`。两种方式都需要 Microsoft Edge WebView2。发布页还提供校验值、源码及 FFmpeg 和 x264 等依赖的许可说明。

## 界面截图

[![RustVault 文件库首页，展示固定文件夹、风景照片、视频和 TypeScript 文件](docs/screenshots/library.jpg)](docs/screenshots/library.jpg?raw=1)

| 视频播放 | 图片浏览 | 代码预览 |
| :---: | :---: | :---: |
| [![播放器中的南极光延时摄影，可见倍速、时间轴和全屏按钮](docs/screenshots/video.jpg)](docs/screenshots/video.jpg?raw=1) | [![图片浏览器中的高山湖泊，顶部提供缩放、旋转和翻页工具](docs/screenshots/photo.jpg)](docs/screenshots/photo.jpg?raw=1) | [![深色模式下的 TypeScript 预览，带语法高亮、行号和复制代码按钮](docs/screenshots/code.jpg)](docs/screenshots/code.jpg?raw=1) |

<details>
<summary>演示素材来源</summary>

截图来自 Windows 桌面端的英文界面，使用独立演示保险箱。风景照片来自 [Unsplash](https://unsplash.com/license)，视频分别为 NASA 科学可视化工作室的[南极光延时摄影](https://svs.gsfc.nasa.gov/31281/)和 NASA 约翰逊航天中心的 [Earth Illuminated](https://commons.wikimedia.org/wiki/File:Earth_Illuminated-_ISS_Time-lapse_Photography.webm)。

</details>

## 功能一览

| 场景 | 可以做什么 |
| --- | --- |
| 整理文件 | 拖入文件或整个文件夹，保留目录结构。支持固定目录、搜索、批量移动、导出和回收站还原。 |
| 浏览照片 | 按当前目录和排序连续翻页，旋转图片，查看尺寸和 EXIF 信息。单击或轻点画面可隐藏或显示两侧翻页按钮和底部快捷键提示栏，双击可缩放。 |
| 播放影音 | 视频支持原画播放和 FFmpeg 实时转码。在电脑上移动鼠标或在手机上轻点画面，即可用播放键两侧的按钮切换上一集、下一集。音乐播放器可显示专辑封面和同步歌词。 |
| 编辑文本 | 预览 Markdown、分屏编辑、格式化 JSON，保存时保留受支持的原始编码。 |
| 管理保险箱 | 设置空闲自动锁定，检查文件完整性，生成离线恢复密钥。 |

### 整理大量文件

[RustVault 0.1.4](https://github.com/holydoooge/rust-vault/releases/tag/v0.1.4) 让桌面端和浏览器分别解锁、独立计时。文件工具改在主界面打开，浏览图片时会提前加载相邻照片。

- **分页与排序**　默认按名称升序排列，每页 100 项。底栏显示总数和页码，可以输入页码跳转、切换成每页 50 或 200 项，也可以改用连续滚动。窄屏下点第二列表头旁的箭头，可切换显示和排序字段。
- **导入与移动**　在「全部文件」中拖入文件后，可以直接导入当前目录，也可以从目录树另选位置。在分类或搜索结果页拖入时，先从目录树选择目标位置。拖入导入保留磁盘上的原件。移动文件和文件夹也使用这棵目录树。
- **定位到所在目录**　在搜索结果或分类里打开文件菜单，选择定位。应用会自动翻到目标页，滚到该文件并短暂高亮。连续滚动模式也可直接定位。
- **多选 → 批量重命名**　可以添加前后缀、按字面查找替换，或按显示顺序统一编号。预览会保留文件扩展名并标记冲突。页码模式只选择当前页，如需跨页选择，可切换到连续滚动，选中已加载的项目。
- **文件工具 → 重名修复**　同一目录的文件和文件夹共用名称，判断重名时忽略大小写。导入、移动和还原会自动添加编号，例如 `照片 (1).jpg`。新建和手动改名遇到冲突会提示。旧库可以先预览，确认后保留最早创建的原名，给其余项目编号。
- **文件工具 → 空间分析**　灰色标题下嵌套显示子目录和文件。面积代表大小，颜色对应文件类型。点目录标题可以放大，点文件色块可查看路径、大小和占比，再点定位即可在列表中高亮文件。也可以按类型或大文件查看。加密占用包含密文和缩略图，原始大小按加密前的字节数统计。回收站单列，图表不计索引、备份和文件系统分配开销。
- **文件工具 → 重复文件**　快速扫描排除回收站，按大小筛选后在内存中分块解密并计算内容摘要。「同大小对比」列出内容不同的版本，可任选两个版本对比。「完全重复」可逐个处理或勾选多份，确认后会与保留项逐字节复核，再移入回收站。每组至少保留一份，彻底删除后才释放空间。
- **深度扫描**　除精确查重外，还通过图片颜色与明暗、视频的四帧画面、三段音频的频谱或文本片段查找相似内容。可以按类型筛选、并排预览、查看跳过的文件及原因。即使相似度为 100 分也需要核对原文件。大型库会筛选候选项，最多显示 1,000 对。样本和特征仅在内存中使用。
- **处理扫描结果**　完全重复、同大小对比、疑似重复和已跳过都可按类型筛选。同组文件会一起显示，方便跨类型核对。圆点用于挑选对比版本。可写模式下，点文件旁的回收站可单独处理，也可以勾选方框，确认路径后批量移入回收站。同一个文件出现在多个配对里也只计一次。切换筛选时会清空勾选。没有核实过相同副本的文件，请先确认内容。
- **文件工具**　在主区域打开。点标题旁的返回箭头可回到之前的文件列表。扫描期间可以切换到其他分类，再回到「重复文件」查看进度和结果。定位文件后也能继续查看上次结果。新增或编辑过的内容需要重新扫描。结果只留在本次解锁的会话内，锁定、退出或刷新页面后清空。
- **视频播放模式**　点播放器设置旁的模式按钮，依次切换「播完暂停」（默认）、「单集循环」和「顺序播放」。顺序播放跟随当前列表的筛选和排序，跨页时跳过其他类型的文件，最后一集结束后停止。
- **文件工具 → 浏览设置**　文件和文件夹的缩略图可以分别开关。开启「模糊缩略图」后，可对照示例图分别调整模糊度和透明度。透明度越高，缩略图越淡。设置适用于列表、网格、文件夹封面和查重结果，打开预览或并排对比时仍显示清晰内容。桌面端和各浏览器独立保存偏好。
- **照片预加载**　当前照片解码完成后，RustVault 会立即开始准备附近最多 12 张照片，优先照顾翻页方向。空间充足时，也会保留最近看过的照片，方便回翻。预加载按像素尺寸和文件大小估算额外内存，电脑上最多使用 512 MiB 的预算，触屏或低内存设备会自动调低。关闭预览或页面转入后台时会释放预加载的图片。浏览器报告已开启省流量模式或当前为 2G 网络时暂停预加载。

## 从源码构建

以下命令在 **Windows x64 的 PowerShell** 中运行。完整构建会把前端资源嵌入程序，因此需要先生成 `ui/dist`。只想运行核心库测试，可以直接跳到[开发与测试](#开发与测试)。

### 1. 准备环境

- Git、Rust 稳定版（MSVC 工具链）、Visual Studio C++ 构建工具和 Windows SDK
- Node.js 和 npm，建议使用 Node.js 24.15 或更高的 24.x 版本，或 26.x
- vcpkg、LLVM（含 `libclang.dll`）和 Microsoft Edge WebView2 运行时

```powershell
git clone https://github.com/holydoooge/rust-vault.git
Set-Location rust-vault
vcpkg install "ffmpeg[avcodec,avformat,swresample,swscale,x264]:x64-windows-static-md"
```

按照[工具链配置示例](.cargo/config.toml.example)设置 `VCPKG_ROOT` 和 `LIBCLANG_PATH`。也可以复制示例并把两个路径改成实际安装位置。本机配置已加入 `.gitignore`。

```powershell
if (-not (Test-Path .cargo/config.toml)) {
    Copy-Item .cargo/config.toml.example .cargo/config.toml
}
```

### 2. 构建并运行

```powershell
npm.cmd --prefix ui ci
npm.cmd --prefix ui run build
.\scripts\check-toolchain.cmd
cargo build --locked --release -p rust-vault-app
.\target\release\rust-vault-app.exe
```

如果预检提示缺少 FFmpeg 头文件，请核对 vcpkg 安装目录和 `x64-windows-static-md` 目标。如果提示找不到 `libclang.dll`，请将 `LIBCLANG_PATH` 指向包含该文件的目录。

## 首次使用

1. 选择一个空目录创建保险箱，设置主密码。建议把保险箱放在源码目录之外。
2. 在 **设置 → 安全与恢复** 中生成应急恢复密钥，将 `.rvkey` 文件或打印恢复卡离线保存，与保险箱分开存放。
3. 先导入几份样例文件，保留原件。锁定后重新解锁，试着预览、导出并比对内容，再决定是否启用导入后删除原件的选项。

> [!IMPORTANT]
> 恢复密钥可用于重置主密码，无法替代文件备份。请在完全退出应用后，把整个保险箱目录备份到另一处。若主密码和有效恢复密钥同时丢失，项目没有在线找回渠道。

### 数据保存在什么地方

RustVault 使用 Argon2id 从主密码派生密钥，使用 XChaCha20-Poly1305 加密数据。文件按块存储，播放器可以按需读取指定片段。保险箱目录中的主要文件如下。

| 路径 | 用途 |
| --- | --- |
| `vault.meta.json` | 保险箱头信息，解锁时需要 |
| `index.enc` | 加密的文件和目录索引，包含回收站记录 |
| `blobs/` | 加密的文件内容和缩略图 |
| `.meta_backups/` | 保险箱头和索引的滚动备份 |
| `vault.config.json`、`tls/` | 本地设置及局域网 HTTPS 证书和私钥 |

导出的文件是明文。导入时保留的原件、复制到剪贴板的内容，以及其他设备上另存的文件也需要单独管理。

## 局域网访问

1. 在电脑上解锁保险箱，打开 **设置 → 内网 WebUI**。如果只想看照片或播放视频，可以先开启 **内网只读预览模式**。
2. 点击 **启动 HTTPS 服务**，用同一局域网下的设备打开界面提供的地址。默认端口为 `8443`。
3. 服务使用自签名证书。首次连接时，先核对浏览器显示的 SHA-256 证书指纹与桌面端一致，再输入主密码。无法核对时请暂缓登录。
4. 用完后可在桌面端查看在线设备、结束指定会话或停止服务。建议仅在可信局域网内使用，避免将端口暴露到公网。

**离开电脑后用手机访问**　先在 **设置 → 内网 WebUI** 开启 **允许客户端锁定时登录 WebUI**，启动服务，再点桌面端的 **立即锁定**。保持 RustVault 运行。在手机上输入主密码只会登录这个浏览器。该选项默认关闭，关闭时需要先在电脑上解锁才能新建网页会话。

桌面客户端和每个浏览器会话分别计时。锁定客户端不会退出已登录的网页，网页退出也只结束当前会话。同一浏览器中共享登录 Cookie 的标签页属于同一会话。要断开所有网页，请在桌面端结束全部内网会话或停止服务。退出程序或切换保险箱会结束所有会话。只要仍有会话在使用，服务进程就需要在内存中保留解密所需的密钥，最后一个会话结束时释放。

## 开发与测试

### 核心库

以下命令只需 Rust 和对应的平台构建工具，无需 Node.js、FFmpeg 或前端构建产物。

```powershell
.\scripts\check-toolchain.cmd --headless
cargo test --locked -p vault-core --no-default-features --lib --test listing_regressions --test organization
```

### 前端

在安装前端依赖后运行类型检查和单元测试。

```powershell
npm.cmd --prefix ui run typecheck:tests
npm.cmd --prefix ui test
```

### 代码导航

| 目录 | 职责 |
| --- | --- |
| [crates/vault-core](crates/vault-core) | 加密存储、文件索引、媒体处理、局域网服务和集成测试 |
| [src-tauri](src-tauri) | 桌面窗口、托盘、系统集成和 Tauri 命令 |
| [ui/src](ui/src) | 桌面端与 WebUI 共用的界面、播放器和 API 适配层 |
| [scripts](scripts) | Windows 构建环境预检 |

## 反馈问题

请附上系统和浏览器版本、复现步骤、预期结果与实际结果。涉及文件的故障，尽量使用可公开的最小样例复现。发帖前请遮盖截图和日志中的用户名、本机路径、文件名及网络地址。请勿上传真实保险箱、主密码、恢复密钥、恢复卡或证书私钥。

## 贡献者

[**holydoooge**](https://github.com/holydoooge) 负责项目维护与产品设计。两位 AI 助手参与了开发。

- **GPT**（OpenAI Codex）协助代码审查、缺陷修复、测试与版本发布。
- **Gemini**（Google）协助功能开发与缺陷修复。
