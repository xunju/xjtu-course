# Windows 安装包

项目提供源码运行和 Electron Windows 安装包。`desktop:package` 先用 electron-builder 在独立的 `dist/inno-build/win-unpacked` 构建完整应用，再用本机 Inno Setup 6 生成当前用户安装器。独立构建目录不会覆盖当前运行的 `dist/win-unpacked`。运行时依赖与 OCR 模型必须预置并通过验证。

## 本地构建

按[源码说明](../README.md#从源码运行)准备 Node.js、Python 3.12、FFmpeg 和 `.ocr-venv` 后执行：

```powershell
cd xjtu-course
npm.cmd ci
npm.cmd run desktop:prepare-runtime
npm.cmd run verify-runtime
npm.cmd run desktop:package
```

构建脚本使用本地 Electron。需要 Inno Setup 6；编译器从标准安装目录和 PATH 查找，也可设置 `INNO_SETUP_ISCC` 为完整路径或 `INNO_SETUP_DIR` 为目录。缺少编译器时明确失败，不会自动回退。`scripts/build-installer.ps1 -Iscc <路径>` 使用同一完整构建流程与 package.json 版本号。

安装器无需管理员权限，安装到 `%LOCALAPPDATA%\Programs\XJTU Course PDF`，创建直接启动 Electron EXE 的桌面和开始菜单快捷方式，不调用 PowerShell、不要求加载插件。固定 AppId 用于覆盖升级；用户数据、输出、缓存不属于卸载删除范围。

升级前需完成任务并退出客户端。安装器不强制结束进程：目标 EXE 运行、服务仍有任务或服务无法识别时拒绝覆盖；仅对可确认空闲的匹配服务请求停止。2026-11-13 已用 Inno Setup 6.7.4 编译出 `dist\XJTU-Course-PDF-Setup-0.6.5.exe`，并验证旧版后台缺少 `activeJobs` 时安装器以退出码 7 拒绝覆盖且不创建目标目录，原后台保持可用。正式发布仍需接入签名。

兼容排查可显式运行 `npm run desktop:package:nsis`，不作为 Inno Setup 验收结果。

生成文件：

```text
dist\XJTU-Course-PDF-Setup-0.6.5.exe
```

生成免安装的 Windows x64 便携版可执行 `npm.cmd run desktop:package:portable`，产物为 `dist/XJTU-Course-PDF-<版本>-portable.exe`。

## GitHub Release

发布流水线需要在 Windows runner 上安装 Node.js、准备 `runtime/` 后执行 `npm run desktop:package`。

工作流通过 `runtime_url`/`runtime_sha256` 输入或仓库变量 `DESKTOP_RUNTIME_URL`/`DESKTOP_RUNTIME_SHA256` 获取预先准备好的便携运行时 ZIP。ZIP 顶层直接是 node.exe、python-base/、python-packages/ 和 ffmpeg/，不再套 runtime/ 目录；必须使用 HTTPS 和完整 SHA-256，校验路径穿越后解压，再实际执行隔离二进制与 OCR 推理测试。版本必须与 package.json 一致。CI 安装全部构建依赖，从 dist 上传真实安装器。该工作流已更新并做结构校验，尚未触发远端发布。

设置页在启动时和点击“检查更新”时只读取本仓库最新稳定 Release。必须附有名称匹配的 Windows 安装包才提示更新，不把 npm-only 或预发布版本误报为桌面升级。只打开本项目正式发布页，不自动下载或执行 EXE。离线不影响本地任务；安装前完成任务并退出应用，设置和任务数据库保留。完整发布与升级链路尚待实机验证。

## 用户安装

用户双击安装包后，桌面会出现“XJTU 课程 PDF”。首次启动直接进入 Electron 桌面客户端，不需要手动加载浏览器扩展；LMS 登录窗口、课程选择、任务管理和 PDF 下载均在客户端内完成。
