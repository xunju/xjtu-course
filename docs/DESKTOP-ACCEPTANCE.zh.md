# 桌面版验收清单

本清单记录 2026-11-16 当前工作区的证据边界。`已验证`表示有自动化测试或本机实机证据；`待实机`表示仍需要重新启动桌面端或真实 LMS 操作，不能用源码和专项测试替代。

| 要求 | 状态 | 证据 |
|---|---|---|
| Electron 主界面、LMS 登录窗口、课程与课次选择 | 已验证 | `desktop/`；真实会话读取 10 门课程，课程 32324 的 2 页 30 节分页扫描通过 |
| 整门课程从录播教材页启动 | 已验证 | 服务端 `argsForJob()` 页面身份校验；桌面服务回归测试 |
| 单节任务从播放页启动 | 已验证 | 服务端 `argsForJob()` 页面身份和 lesson hash 校验；真实 lesson 1298000 捕获过 |
| 任务持久化、恢复、取消、重试 | 已验证 | `test/desktop-server.test.mjs`；后台重启恢复 queued/running 任务 |
| 捕获串行、本地处理池自适应并行数（自动、1、2、3、5、8、10） | 已验证 | 批处理队列实现、资源准入测试、1/2/3/5/10 压力报告、桌面服务回归 |
| 抽帧、OCR、PDF、审计阶段独立状态 | 已验证 | `test/pipeline-stages.test.mjs`、真实便携运行时短视频链路 |
| PDF 下载、打开、定位、路径复制和本机接口 | 已验证 | `test/desktop-server.test.mjs`；realpath 越界和 junction 防护 |
| Node/Python/FFmpeg/FFprobe/OCR 运行时打包 | 已验证 | `npm run verify-runtime`；隔离 RapidOCR 推理成功 |
| Windows 安装器与旧后台安全门 | 已验证 | `dist/XJTU-Course-PDF-Setup-0.6.5.exe`；2026-11-16 重建，389,512,708 bytes，SHA-256 `10AF8D24931A2FCB00806390733651F95A6E889080C285D58BEBB8CD1DDF2531`；旧服务拒绝覆盖且未创建目标目录 |
| 新客户端不复用旧运行时后台 | 已验证 | `runtimeLayout: portable-v1`；旧版空闲升级和有任务拒绝切换测试通过 |
| 输出目录保存与后台一致 | 已验证 | 设置回归测试；当前最新桌面进程已保存到 `E:\大三上\思源\02-课程成品与下载\xjtu-course\xjtu-course-output` |
| 新版本缓存目录切换 | 已验证 | 新版独立目录 EXE 已启动；`/health` 报告 `runtimeLayout: portable-v1`、输出目录和 E 盘缓存目录 |
| 双轨音频回退与无音频提示 | 已验证（自动化+本机故障注入） | 轨道 1/2 选择、静音回退、回退音频传给 ASR/总结、双无音频 `no-audio` 状态和桌面提示已接入；真实课程视频副本已验证轨道 1 优先、轨道 2 回退和双无音频三种结果，原始双轨元数据也有对应回归测试 |
| 课程笔记总结模块 | 已验证（真实整课） | DeepSeek/OpenAI 兼容 Chat/Responses、单节/已完成课次/整课、重试、相对 Markdown/PDF 链接和密钥安全存储回归通过；真实课程 32324 已完成 30/30 节总结，目录含 30 个 `summary.md`、30 个 `summary.pdf`、`course-summary.md`、`course-summary.pdf` 和 `summary-index.json`，整课索引无缺失引用，文本与 PDF 文本均未发现 API Key、Authorization、Cookie 或签名媒体信息 |
| 独立本地 ASR 组件检测 | 已验证（真实 SenseVoice+doctor+组件构建链路） | 主程序不携带 ASR 模型；组件清单校验、平台/路径安全、安装/升级/卸载、doctor、组件发布目录构建、本机 20 秒离线转录和本地失败→云端回退均已通过；未安装组件时 PDF 流程仍可运行 |
| 真实 XJTU 整门 30 节与课程汇总 PDF | 已验证（legacy+轨道 2+真实总结） | 课程 32324 的 legacy 任务已完成 30/30 课次，输出 30 个单节 `course.pdf` 和有效 `course-all.pdf`；同一课程的轨道 2 storyboard 已完成 30/30，全部 manifest 的本地 `sourceVideo`、PNG、`sheets`、时间单元和单调时间戳校验通过，且没有签名 URL；真实总结也完成 30/30 |
| 空闲服务覆盖升级、正式发布和签名 | 部分验证 | 空闲旧服务已安全关闭并启动新版独立目录 EXE；当前 NSIS 安装器已重建，本轮未执行远端发布或代码签名 |

当前工作区保留了新版源码和便携运行时；真实桌面端输出目录、登录态和课程任务需要在验收机上重新确认。

当 LMS CDP 登录态暂时不可用、但课次视频已经完整缓存在本机时，可以用离线入口补做最新轨道 2 分镜验收：

```powershell
npm run storyboard:offline -- `
  --cache "E:\课程数据\视频缓存\32324\0.3_0.03_0.999_0.98_0.999_0.99" `
  --out "E:\课程数据\xjtu-course-output\32324\0.3_0.03_0.999_0.98_0.999_0.99" `
  --dry-run
```

先用 `--dry-run` 核对课次与输出目录映射；确认无误后移除该参数。默认保留已有同源 `storyboard-track-2/manifest.json`，需要重算时再加 `--force`，也可以用 `--lesson-ids` 只处理指定课次。该入口只读本地视频，不会访问 LMS 或保存签名媒体 URL。

最近一次组合专项回归：串行完整测试 645 项中 637 通过、8 项可选宿主依赖跳过、0 失败；语法检查 123 个文件通过，`npm run verify-runtime` 通过。并行运行完整测试时曾出现 1 个端口/子进程启动竞态，桌面服务测试串行重跑 11/11 通过。真实课程 32324 的轨道 2 storyboard 已完成 30/30：30 个 manifest 均为 `sourceTrack=2`、`offline=true`，本地视频、分镜图、时间单元齐全，签名 URL 命中为 0。真实整课总结 30/30 的 Markdown/PDF、索引和密钥泄露检查也已完成。

最终成品目录应在真实验收完成后填写；在此之前不把历史中间文件标记为当前课程的已验收发布项。
