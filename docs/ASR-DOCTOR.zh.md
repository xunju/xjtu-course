# 本地 ASR 组件清单与 Doctor

ASR 服务端不是桌面应用主流程的一部分，用户可以独立安装任意兼容
`POST /v1/audio/transcriptions` 的本地服务（FunASR、sherpa、whisper-server 等）。
应用提供组件清单、诊断接口和可选组件目录管理，帮助安装器、命令行和桌面设置页使用同一套判据。

```powershell
# 人类可读诊断；有必需项不可用时退出码为 1
npm run asr:doctor

# 机器可读诊断（不会输出 key）
node bin/asr-doctor.mjs --json

# 读取独立安装器可消费的组件清单
node bin/asr-doctor.mjs --manifest

# 管理独立本地 ASR 组件目录
npm run asr:component -- status
npm run asr:component -- install --source E:\Downloads\xjtu-local-asr
npm run asr:component -- config
```

清单包含五类组件：随应用打包的客户端、`asr.json` 配置、OpenAI 兼容端点、服务端模型，以及可选的 `manage.start` 生命周期启动器。Doctor 只读取配置、检查绝对路径并探测端点，不会自动启动或停止服务，也不会改变转写流程。

本机服务示例：

```json
{
  "baseUrl": "http://127.0.0.1:8000/v1",
  "model": "paraformer-zh-2024-03-09",
  "language": "zh",
  "manage": {
    "start": ["D:/asr/.venv/Scripts/python.exe", "D:/asr/server-sherpa.py"]
  }
}
```

Doctor 的 `ok` 只表示必需项可用；没有配置 `manage.start` 不算错误，因为服务可以由用户手动启动。输出会移除 `key` 和 `fileKey`，可以直接保存到日志或交给安装器处理。

