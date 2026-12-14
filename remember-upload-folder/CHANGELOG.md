# 更新日志（Changelog）

本文件记录 **上传目录记忆助手（Remember Upload Folder）** 每个版本的主要变更。

---

## v2.3.0 (2026-12-11)

- **默认粒度调整**：将全局默认匹配粒度设为 **完整 URL + 锚点**（`full_hash`），开箱即适配 Vue/React 等单页应用（SPA）的 `#/` 路由及 `?` 查询参数。
- **重装不丢失配置**：新增本机设置持久化（`%LOCALAPPDATA%\RememberUploadFolder\settings.json`），重新解压覆盖、重装或移除后重新加载扩展时，自动保留并恢复全局默认粒度与单站自定义规则。
- **存储安全增强**：为 `folders.json` 和 `settings.json` 加入容错写入（`WriteFileSafe`）及读取保护，避免杀毒软件/文件锁导致已有目录记忆被覆盖。

## v2.2.0 (2026-12-11)

- **大幅提升打开速度**：重写 Windows 本地助手（`ruf-host.exe`），彻底移除 `System.Windows.Forms` 与 `System.Drawing` 依赖，直接通过 COM 调用系统底层 `IFileOpenDialog`，并启用 `FOS_DONTADDTORECENT` 跳过系统最近项目同步写入。
- **预热与缓存机制**：启动时预加载 `comdlg32.dll` / `explorerframe.dll` 并预创建就绪对话框实例，缓存目录 `IShellItem` 句柄；网页加载时自动发送 `NATIVE_PREWARM` 预热当前页面目录。

## v2.1.0 (2026-12-11)

- **修复高分屏模糊问题**：为 `ruf-host.exe` 嵌入 `PerMonitorV2` DPI 清单（`ruf-host.manifest`）并在启动时调用 `SetProcessDpiAwarenessContext`，解决 125%/150%/200% 缩放屏幕下文件选择框文字模糊的问题。
- **常驻长连接优化**：将 Native Messaging 改为单一常驻长连接（随 Edge 预热、空闲 0% CPU、随 Edge 关闭自动退出），消除每次点击上传重新启动进程的延迟；直接挂载到 Edge 前台窗口句柄。

## v2.0.0 (2026-12-09)

- **原生文件框架构**：升级为 Edge 扩展 + Windows 本地助手（Native Messaging）架构，移除纯扩展版在 `http://` 页面弹出的辅助窗口；同时支持 `http://` 与 `https://`，不限记忆页面数量，记录保存在 `%LOCALAPPDATA%\RememberUploadFolder\folders.json`。
- **全面中文化**：完成扩展名称、工具栏弹窗、系统文件选择框标题与筛选器、安装/卸载脚本及使用文档的简体中文翻译。
- **零输入一键安装**：在 `manifest.json` 中内置固定公钥（固定扩展 ID：`gonkcledimnhndebfaodcjihkpfgpnhg`），双击 `native-host\install.bat` 即可自动完成注册，无需手动复制粘贴扩展 ID。
- **弹窗管理增强**：新增本地助手连接状态、重新检测按钮、当前页面已记忆路径展示，以及单页清除 / 全部清空功能。

## v1.0.0 (2026-12-08)

- **初始版本**：纯 Edge Manifest V3 扩展，通过拦截 `<input type="file">` 点击与编程式 `input.click()`，实现按不同网页分别记忆上传目录，支持 4 种页面匹配粒度与单站覆盖配置。
