# Plume

面向 Windows 11 的轻量级、高性能、现代化本地文件管理器，基于 **Tauri v2 + Rust + React + TypeScript + Tailwind CSS** 构建。

## 核心特性

- **非阻塞异步架构**：基于 Win32 `FindFirstFileExW`（`FindExInfoBasic` + `LARGE_FETCH`）的异步可取消目录枚举与 `StrCmpLogicalW` 自然排序；SMB 网络盘独立 1.5s 超时探测，断网不卡死。
- **零第三方 Shell 扩展注入**：高频右键菜单全自建，按需隔离调用原生属性页、默认打开、终端、VS Code 与资源管理器定位。
- **内存严格有界**：列表与缩略图网格强制 `@tanstack/react-virtual` 虚拟滚动；自定义异步协议 `icon://`、`thumb://`（`IShellItemImageFactory` + 64 MB / 500 项双重上限 LRU）、`media://`（HTTP `Range` 流式预览），杜绝 Base64 IPC 膨胀。
- **原生 Windows 11 体验**：
  - 文件夹缩略图内部图片预览与全类型高分图标，`Ctrl + 滚轮` 平滑缩放并自动联动详细列表（紧凑/舒适/宽敞）与缩略图网格。
  - Windows Fluent 浅色/深色双主题（默认浅色、默认显示隐藏文件）、无边框多标签页、单/双栏分屏（`F3`）、侧栏/双栏/预览栏拖拽调宽与窄窗自适应。
  - 系统剪贴板 `CF_HDROP` 双向互通、双向系统拖放（含 OLE `DoDragDrop` 拖出）、回收站删除（`Delete`）与确认彻底删除（`Shift+Delete`）、全量输入控件中文 IME 防误触。
- **生产力工具**：独立异步传输队列（暂停/恢复/取消、同名冲突决策）、Everything IPC 全盘秒搜（含多线程自动降级）、右侧预览窗格与 `Space` QuickLook（图片缩放/代码高亮/Markdown/PDF/音视频 + 异步 MD5/SHA-256 校验和）、批量重命名器、异步文件夹体积分析、Bandizip / 7-Zip 压缩解压、「此电脑」主页视图、首字母快速定位与地址栏自动补全。

## 下载试用

前往 [Releases](https://github.com/yihao0416-spec/Plume/releases) 下载最新版本的：
- **`Plume.exe`**：免安装绿色单文件版（Windows x64，双击即用）
- **`Plume_0.1.0_x64-setup.exe`**：标准 NSIS 安装包

> 运行环境要求：Windows 11 / Windows 10 x64（系统已内置 WebView2 Runtime）。

## 常用快捷键

| 快捷键 | 功能 |
| :--- | :--- |
| `Ctrl+T` / `Ctrl+W` / `Ctrl+Tab` | 新建 / 关闭 / 切换标签页 |
| `F3` | 切换单栏 / 双栏模式 |
| `Alt+Left` / `Alt+Right` / `Alt+Up` / `Backspace` | 后退 / 前进 / 返回上一级 |
| `Ctrl+L` | 聚焦编辑地址栏（支持自动补全） |
| `Ctrl+F` / `Ctrl+Shift+F` | 当前目录即时过滤 / Everything 全盘秒搜 |
| `Space` | 快速预览（QuickLook） |
| `F2` / `F5` | 智能重命名（仅选中主文件名）/ 刷新 |
| `Ctrl+C` / `Ctrl+X` / `Ctrl+V` | 与系统互通复制 / 剪切 / 粘贴 |
| `Delete` / `Shift+Delete` | 移入回收站 / 确认彻底删除 |
| `Ctrl+滚轮` / `Ctrl+=` / `Ctrl+-` / `Ctrl+0` | 缩放列表密度与缩略图尺寸 / 重置 |

## 本地开发与构建

```powershell
# 安装前端依赖
pnpm install

# 开发模式运行
pnpm tauri dev

# 前端构建与类型检查
pnpm build

# Rust 编译检查与单元测试
cargo check --manifest-path src-tauri/Cargo.toml
cargo test --manifest-path src-tauri/Cargo.toml

# 打包 Release 与 NSIS 安装包
pnpm tauri build --bundles nsis
```
