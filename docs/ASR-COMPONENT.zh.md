# 可选本地 ASR 组件

## 从发布页安装

Windows 便携版的「本地语音转录」页支持 **在线下载并安装**。也可在 [xjtu-course 发布页](https://github.com/xunju/xjtu-course/releases/latest) 下载同版的 `XJTU-Course-PDF-ASR-*.zip`，点击 **从压缩包安装**，再点击 **测试转录**。组件在本机 CPU 上运行，无需模型 API 密钥。已有 OpenAI 兼容服务的用户也可以通过本页所述配置使用自己的服务。

## 从官方 npm 包构建

在 Windows x64 上按 README 配置 Node.js 后，执行：

```powershell
npm.cmd install --prefix .tmp/asr-vendor --ignore-scripts --save-exact sherpa-onnx-node@2.0.3 sherpa-onnx-win-x64@2.0.3
npm.cmd run asr:component:sensevoice
npm.cmd run asr:component:pack
```

脚本会验证 SenseVoiceSmall 和 Silero VAD 的大小及 SHA-256。再分发时通过构建参数 `--licenses <目录>` 加入 FunASR 模型、Sherpa-ONNX、ONNX Runtime、Silero VAD 和 Node.js 的许可文本。SenseVoiceSmall 由 FunAudioLLM 发布，组件保留模型名、来源及署名。

主程序只带 ASR 客户端和检测逻辑，不把 Python 推理环境和模型塞进桌面安装包。组件包是一个目录，根目录必须有 `asr-component.json`，并包含清单中声明的启动程序和模型文件。

最小清单示例：

```json
{
  "format": 1,
  "id": "local-asr",
  "version": "1.0.0",
  "platform": "win32-x64",
  "baseUrl": "http://127.0.0.1:8766/v1",
  "model": "sensevoice",
  "language": "zh",
  "start": ["server.exe", "--port", "8766"],
  "files": ["server.exe", "models/sensevoice.bin"]
}
```

`baseUrl` 必须是本机地址，`start` 使用命令数组，避免安装包通过 shell 执行任意字符串。组件服务需要实现 `GET /health` 或兼容的 `/v1/models`，转录接口遵循 `docs/asr-contract.md` 的 `/audio/transcriptions` 协议。

命令行可以检查、安装、升级、卸载和写入配置：

```powershell
npm run asr:component -- status
npm run asr:component -- install --source E:\Downloads\xjtu-local-asr
npm run asr:component -- upgrade --source E:\Downloads\xjtu-local-asr
npm run asr:component -- config
npm run asr:component -- uninstall
```

升级采用临时目录校验后替换；旧版本保留为 `.backup-*`，卸载目录保留为 `.removed-*`，组件损坏时不会覆盖原版本。桌面端“本地 ASR 组件”页面提供同一套安装、升级、卸载和状态查看入口。

组件未安装、服务未启动或服务运行失败时，PDF 生成仍然继续；课程笔记会保留已确认的 PPT/OCR/字幕证据，并在笔记中明确写出没有课堂转录。桌面端安装组件后，如果用户没有已有 ASR 地址，会自动把组件写入 `DSH_HOME/asr.json` 并启用；已有配置或用户显式关闭时保留原选择。

## 发布独立组件目录

发布机不需要把 ASR 模型提交到主程序仓库。先准备好包含服务程序、运行环境和模型的目录，再由下面的命令校验并生成可交付目录：

```powershell
npm run asr:component:build -- --source E:\build\xjtu-local-asr --out E:\release\xjtu-local-asr
```

命令会重新检查 `asr-component.json`、平台、启动程序和 `files` 中声明的文件，并写入 `ASR-COMPONENT-BUILD.json` 记录组件版本和生成时间。输出目录已经存在时命令会停止；确认要覆盖时显式加 `--force`。这样可以在没有真实模型的开发机上验证打包流程，同时避免误把大型 Conda 环境或密钥带入组件包。

## 构建 SenseVoice Windows 组件

DeepSeek 桌面端已经提供 `sherpa-onnx` Windows x64 原生库和 SenseVoice 的处理思路，但安装包本身不携带模型。可以用本机 DeepSeek 运行时构建独立组件；脚本会从 Hugging Face 镜像下载并校验 INT8 SenseVoice、tokens 和 Silero VAD，模型只进入组件目录，不进入主程序：

```powershell
npm run asr:component:sensevoice -- `
  --source E:\app\deepseek `
  --out E:\release\xjtu-local-asr `
  --force
```

如果已经把 DeepSeek 的 `app.asar` 解包到另一个目录，可额外指定包含 `node_modules` 的 `dsh` 目录：

```powershell
npm run asr:component:sensevoice -- `
  --source E:\app\deepseek `
  --package-root C:\Temp\dsh-asar\dsh `
  --out E:\release\xjtu-local-asr
```

生成后先运行 `npm run asr:component:build -- --source E:\release\xjtu-local-asr --out E:\release\xjtu-local-asr-checked` 做清单校验，再安装到桌面端。组件首次启动时只在本机 CPU 上运行，默认使用 2 个线程；如果机器内存较小，继续保持主程序的并行任务数为 1–2，避免 ASR 与视频抽帧同时占满内存。
