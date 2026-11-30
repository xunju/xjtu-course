# XJTU Course PDF

将西安交通大学 LMS 课程录播整理为课次 PDF。桌面版支持课程分页扫描、课次选择、OCR、页面校对、整课合并，以及可选的课程笔记和讲解转录。

## Windows 下载

在 [GitHub Releases](https://github.com/xunju/xjtu-course/releases/latest) 下载 Windows x64 便携版 EXE，双击启动。便携版包含 Node.js、Python、FFmpeg 和 OCR 运行时。打开程序后，在内置 LMS 窗口中登录，选择课次并开始生成。有讲解转录需求时，可在「本地 ASR 组件」页安装组件或配置已有的 ASR 服务。

## 开发和构建

```powershell
npm ci
npm run check
npm test
npm run desktop
```

按 [Windows 打包说明](docs/INSTALLER.zh.md) 准备 `runtime/` 后，用 `npm run verify-runtime` 验证运行时。运行 `npm run desktop:package:portable` 可生成便携版。

课程输出、录播、缓存以及登录或 API 凭据保存在本机。

## 参考项目

- [dsh-video-storyboard](https://github.com/SAOS-3624/dsh-video-storyboard)（Apache-2.0）
- [XJTU-PPT-Capture-Extension](https://github.com/MeowSaint/XJTU-PPT-Capture-Extension)（MIT）

许可和署名见 [第三方许可](THIRD_PARTY_LICENSES/README.md)。
