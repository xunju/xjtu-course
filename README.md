# XJTU Course PDF

将西安交通大学 LMS 课程录播整理为课次 PDF。桌面版支持课程分页扫描、课次选择、OCR、页面校对、整课合并，以及可选的课程笔记和讲解转录。还可将完成课次的本地课件、已有逐字稿和可用音频导出为离线素材包，交给 `siyuan-class-notes` Skill 继续复核并生成课堂学习页。

## Windows 下载

在 [GitHub Releases](https://github.com/xunju/xjtu-course/releases/latest) 下载 `XJTU-Course-PDF-<版本>-portable.exe`，双击启动。支持 Windows x64。便携版包含 Node.js、Python、FFmpeg、OCR 运行时和中文 PDF 字体。打开程序后，在内置 LMS 窗口中登录，选择课次并开始生成。有讲解转录需求时，可在「本地 ASR 组件」页安装组件或配置已有的 ASR 服务。

GitHub Actions 的 `Verify portable release` 会匿名下载正式发布里的 EXE 和语音组件 ZIP、核对 SHA-256，并在空白 Windows 配置中验证启动、在线安装和转录。可用 Windows x64 和 Node.js 24 在克隆目录里运行 `node scripts/verify-portable-release.mjs` 重跑该检查。运行前请先退出桌面应用。

**启动时提示“本地后台服务启动失败”？** 旧版可能在首次检查媒体工具时超时，并不一定是缺少依赖。便携版已内置 Node.js、Python、FFmpeg 和 FFprobe。自 **0.6.11** 起，主窗口不再等待媒体工具的版本检查。侧栏显示“检测中”时请稍候；若显示“未找到”“检测失败”或“检测超时”，请核对提示中的组件，确认便携包完整、程序允许运行。

便携包启动时会先解压，慢速磁盘上可能需要几分钟。若出现“本地后台进程尚未响应”，可选“继续等待”，无需反复双击。若提示 8765 端口被占用，请先确认旧窗口、系统托盘或独立扩展后台中没有未完成的任务，再退出对应程序。若提示原后台正在保存进度，请等它结束后重试，不要强行结束其他 Node 进程。

## 动画 PPT 漏页、重复页怎么办？

从 **0.6.10** 起，可在 **设置 → 画面处理策略** 中选择下列实验选项，保存设置后再启动新任务。默认仍是**传统采样**。如果看不到选项，请核对版本；旧版 0.6.9 不包含此功能。可使用本仓库源码，或在 [Releases 列表](https://github.com/xunju/xjtu-course/releases) 查看对应版本的便携包。

| 课件特点 | 建议策略 | 导出效果 |
|---|---|---|
| 点击一次多一行文字或一张图 | **智能精简** `smart` | 尽量只保留信息完整的一页，保留数字、符号和图片替换等关键变化 |
| 逐步推导、例题先问后答、需要对照中间过程 | **保留各稳定步骤** `full` | 分别保留各稳定画面，过滤部分转场和重复画面，不是逐帧截图 |

想找回智能精简合并的中间图？打开课次的 **页面校对**，在“渐进动画”旁点 **恢复**，然后重新导出。只要课次输出目录及其中的 `scan/` 还在，不需要原视频；回看或补截未采到的画面仍需视频缓存。

建议先用一节课试跑。两段公开讲座的前段测试中，智能精简全流程用时中位数分别增加约 24% 和 10%。极短画面、复杂动画、移动镜头仍可能漏选或多选。详见 [逐页对照、耗时与复测方法](docs/SLIDE-QUALITY.zh.md)。

## 思源课堂笔记 Skill 联动

桌面端可在课程任务中勾选“任务结束后自动导出思源课堂笔记素材”，也可在已完成任务里按课次或批量手动导出。素材包保存在设置的本地输出目录下 `siyuan-class-notes/`，包括课件图片、现有笔记、已有机器逐字稿、（如可用）压缩后的音频，以及可直接查看的离线学习页。导出完成后可打开预览、定位文件夹，或复制交接指令并粘贴给已安装 [siyuan-class-notes Skill](https://github.com/xaio586/siyuan-class-notes) 的 AI 助手，继续核对课件、逐字稿和公式。

导出只使用本机已完成的素材，不会上传录播或自动调用外部 AI；未取得或未核对的内容会保留为缺失/待核验。视频不会被打包，采样轨时间不等于已校准的老师路时间。

**范围说明：** 这是对思源课堂笔记 Skill 的本地文件交接，不是 SiYuan / 思源笔记应用数据库或工作空间的原生插件，也不会自动写入笔记库。若要导入思源笔记应用，请从离线学习页或素材目录手动导入/复制。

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
& $env:PYTHON -m unittest discover -s test -p "test_*.py"
npm.cmd run desktop
```

在 Ubuntu 中，将创建环境的命令改为 `python3.12 -m venv .ocr-venv`，运行 `export PYTHON="$PWD/.ocr-venv/bin/python"`，把 `& $env:PYTHON` 换成 `"$PYTHON"`，把 `npm.cmd` 换成 `npm`。Ubuntu 可运行下列本地视频命令或相同的测试，不需要启动 Electron 桌面客户端。

```sh
node bin/course-ppt.mjs /path/to/allowed-recording.mp4 --out /path/to/output --page-mode smart --ocr
```

`--page-mode` 可选 `smart`、`full` 或 `legacy`（省略时为 `legacy`）。切换策略时，请使用不同的空输出目录。

本地视频可直接生成课次 PDF 和证据笔记。采集 LMS 录播需要能访问西交大 LMS 的本人账号和对应课程权限。课程笔记可以离线生成，也可配置 OpenAI 兼容的文本服务。讲解转录依赖已安装的本地 ASR 组件或用户配置的兼容服务。见 [Windows 桌面使用说明](docs/DESKTOP-APP.zh.md) 和 [ASR 配置说明](docs/ASR-COMPONENT.zh.md)。

## 构建 Windows EXE

完成 Windows 源码依赖安装后，运行 `npm.cmd run desktop:prepare-runtime`、`npm.cmd run verify-runtime`、`npm.cmd run desktop:package:portable`。产物位于 `dist/`。见 [Windows 打包说明](docs/INSTALLER.zh.md)。

课程输出、录播、缓存以及登录或 API 凭据保存在本机。

## 参考项目

- [dsh-video-storyboard](https://github.com/SAOS-3624/dsh-video-storyboard)（Apache-2.0）
- [XJTU-PPT-Capture-Extension](https://github.com/MeowSaint/XJTU-PPT-Capture-Extension)（MIT）
- [siyuan-class-notes](https://github.com/xaio586/siyuan-class-notes)：思源课堂笔记 Skill 的作者项目；本仓库参考其本地素材交接与课堂复核流程，桌面导出、服务端 API 和离线预览由本项目实现。

许可和署名见 [第三方许可](THIRD_PARTY_LICENSES/README.md)。
