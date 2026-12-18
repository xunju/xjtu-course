# 思源课堂笔记 Skill 联动

## 目标与边界

让 XJTU Course PDF 的已完成课次能够安全、可复现地交接给已安装的 `siyuan-class-notes` Skill，减少手动找课件、逐字稿和音频的步骤。功能是本地文件交接，不会将视频或认证链接发送到 Skill 服务，也不等于原生 SiYuan 笔记库写入。

参考项目：[xaio586/siyuan-class-notes](https://github.com/xaio586/siyuan-class-notes)。参考其 Skill 文件契约与课堂复核流程；本仓库自行实现素材导出、队列/API、桌面按钮和离线预览。

## 使用流程

1. 选课程、勾选课次；可勾选自动导出，或在任务面板里按课次/整批手动导出。
2. 服务从任务输出中读取已完成的课次及校对选择，导出到用户配置的输出目录 `siyuan-class-notes/<课程号-随机后缀>/`。新目录不会覆盖旧导出。
3. 在任务面板打开 `study.html` 预览、定位文件夹，或复制 AI 交接指令。
4. 将指令粘贴给已安装 Skill 的本地 AI 助手。助手按 `export.json` 逐节读取数字课次目录中的文件，在确认内容后继续构建课堂笔记。

## 素材契约

每个课次目录可能包含：

- `lesson.json`、`slides.json`：课名、课次、选中的课件图及其来源信息；轨道偏移标为未核验。
- `frames/`：校对选择的课件图片。
- `notes.html`：已有总结和待补充位置，所有导入文本作为纯文本转义。
- `transcript.json`：已有机器转录；未准备好时不创建。
- `audio-clear.ogg`：可读到本机音轨时生成的单声道低码率压缩音频；不是完整视频。
- `preview.html`：可脱机打开的本地预览。

目录顶层的 `export.json` 列出成功课次与失败原因。带查询参数的链接会从文本中剔除，以避免输出可能含认证信息的临时 URL。没有音频/逐字稿/图像的缺项不会被伪装成已完成。

## 验证

- `test/siyuan-export.test.mjs` 覆盖课次筛选、素材导出、音频回放路径、HTML 转义、带参数链接剔除和输出目录越界拒绝。
- `test/desktop-server.test.mjs` 用本机测试服务验证导出 API、状态轮询、持久化和非法请求。
- `test/desktop-settings.test.mjs` 确认自动开关、单节/批量交接入口已挂接桌面层。
- 所有验证通过仍不代表 LMS 登录、真实课件内容或第三方 AI 的实际运行已验证。
