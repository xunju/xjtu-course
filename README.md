# XJTU Course PDF

将西安交通大学 LMS 课程录播整理为课次 PDF。桌面版支持课程分页扫描、课次选择、OCR、页面校对、整课合并，以及可选的课程笔记和讲解转录。

## Windows 下载

在 [GitHub Releases](https://github.com/xunju/xjtu-course/releases/latest) 下载 `XJTU-Course-PDF-<版本>-portable.exe`，双击启动。支持 Windows x64。便携版包含 Node.js、Python、FFmpeg、OCR 运行时和中文 PDF 字体。打开程序后，在内置 LMS 窗口中登录，选择课次并开始生成。有讲解转录需求时，可在「本地 ASR 组件」页安装组件或配置已有的 ASR 服务。

GitHub Actions 的 `Verify portable release` 会匿名下载正式发布里的 EXE 和语音组件 ZIP、核对 SHA-256，并在空白 Windows 配置中验证启动、在线安装和转录。可用 Windows x64 和 Node.js 24 在克隆目录里运行 `node scripts/verify-portable-release.mjs` 重跑该检查。运行前请先退出桌面应用。

## 从源码运行

源码支持 Windows x64 桌面客户端与 Windows、Ubuntu 的命令行工具。使用最新版 Node.js 24 或 26 LTS。最低版本为 Node.js 22.19（22.x）、24.5（24.x）或 26.0（26.x）。另外安装 Python 3.12，并确认 `ffmpeg` 和 `ffprobe` 在 `PATH` 上。Ubuntu 还需 `libsecret-1-dev` 和 `fonts-noto-cjk`，可用 `sudo apt install ffmpeg libsecret-1-dev fonts-noto-cjk` 安装。使用具有简体中文字体的 Windows 环境可正确渲染源码版的中文课程笔记 PDF。

克隆仓库后，在 Windows PowerShell 中运行：

```powershell
git clone https://github.com/xunju/xjtu-course.git
Set-Location xjtu-course
py -3.12 -m venv .ocr-venv
$env:PYTHON = (Resolve-Path .ocr-venv\Scripts\python.exe).Path
& $env:PYTHON -m pip install -r requirements.txt
npm.cmd ci
npm.cmd run check
npm.cmd test
& $env:PYTHON -m unittest discover -s test -p test_course_pdf.py
npm.cmd run desktop
```

在 Ubuntu 中，将创建环境的命令改为 `python3.12 -m venv .ocr-venv`，运行 `export PYTHON="$PWD/.ocr-venv/bin/python"`，把 `& $env:PYTHON` 换成 `"$PYTHON"`，把 `npm.cmd` 换成 `npm`。Ubuntu 可运行下列本地视频命令或相同的测试，不需要启动 Electron 桌面客户端。

```sh
node bin/course-ppt.mjs /path/to/allowed-recording.mp4 --out /path/to/output --ocr
```

本地视频可直接生成课次 PDF 和证据笔记。采集 LMS 录播需要能访问西交大 LMS 的本人账号和对应课程权限。课程笔记可以离线生成，也可配置 OpenAI 兼容的文本服务。讲解转录依赖已安装的本地 ASR 组件或用户配置的兼容服务。见 [Windows 桌面使用说明](docs/DESKTOP-APP.zh.md) 和 [ASR 配置说明](docs/ASR-COMPONENT.zh.md)。

## 构建 Windows EXE

完成 Windows 源码依赖安装后，运行 `npm.cmd run desktop:prepare-runtime`、`npm.cmd run verify-runtime`、`npm.cmd run desktop:package:portable`。产物位于 `dist/`。见 [Windows 打包说明](docs/INSTALLER.zh.md)。

课程输出、录播、缓存以及登录或 API 凭据保存在本机。

## 参考项目

- [dsh-video-storyboard](https://github.com/SAOS-3624/dsh-video-storyboard)（Apache-2.0）
- [XJTU-PPT-Capture-Extension](https://github.com/MeowSaint/XJTU-PPT-Capture-Extension)（MIT）

许可和署名见 [第三方许可](THIRD_PARTY_LICENSES/README.md)。
