# Goal：XJTU LMS 登录回跳闭环与安全确认

## 目标

勾选“记住密码”并保存后，桌面端在持久化 LMS 窗口中自动填充学号和密码并尝试提交登录表单。认证完成后必须回到 `https://lms.xjtu.edu.cn`，并且课程页面 DOM 可读取，才判定登录成功。跳转到 `one.xjtu.edu.cn` 或 `ywtb.xjtu.edu.cn` 一网通办只表示认证可能完成但尚未返回 LMS。密码只在 Windows Credential Manager（`keytar`）或 Electron `safeStorage` 加密回退中保存，自动登录时只在主进程内存和一次性的 LMS 页面脚本调用中使用。

## 阶段与验收

1. **凭据安全边界**：`settings.json`、任务状态、日志、URL 和渲染进程都不接收密码；设置页只显示学号和“已配置”状态。清除凭据后两种存储都删除。
2. **自动填充与提交**：只允许向 `https://lms.xjtu.edu.cn`、`https://login.xjtu.edu.cn/cas/login` 和已确认的 `https://identity1.xjtu.edu.cn/auth/realms/xjtu/` 官方页面注入脚本；识别常见学号、密码和登录按钮，触发 `input/change` 事件并提交一次。统一认证页会自动切换到“账号密码登录”；页面重复加载不会循环提交；用户点击“打开 LMS”可重新尝试。
3. **人工接管**：检测到验证码、滑块、人机验证、OTP 或二次验证时停止自动操作，保留登录窗口让用户完成；没有完整凭据或找不到表单时不报密码内容。
4. **安全确认**：仅在精确的官方统一认证页面上，且按钮文字明确为“继续登录”“确认登录”“返回应用”或“返回 LMS”，并且 `href` 目标严格指向 LMS 或已确认的 LMS broker callback 时，自动点击一次。通用“确认”、验证码、滑块、短信/OTP、MFA、“同意授权”“确认授权”、风险确认和门户页按钮全部交给用户。
5. **门户恢复**：检测到 `one.xjtu.edu.cn` 或 `ywtb.xjtu.edu.cn` 一网通办门户时显示“统一认证已完成 · 尚未返回 LMS”，不把 Cookie 单独当成成功；提供重新打开 LMS 的入口并保留当前认证会话。
6. **回归验证**：自动登录纯函数、来源校验、字段识别、重复提交保护、验证码暂停、门户误跳、LMS 回跳、允许确认按钮、授权按钮禁止点击和凭据不回传测试通过；完整测试只允许已有可选宿主依赖跳过。
7. **桌面验收**：使用新版免安装 EXE，保存凭据后确认登录窗口自动填充；错误密码不会无限重试，统一认证/验证码出现时可手动完成，重启后仍能读取安全存储；最终必须回到 LMS 并读取课程列表。

6. **保存后即时触发**：如果登录窗口已经打开，保存凭据后主进程立即清除旧的 URL 尝试标记并重新执行一次受信任页面检查；如果窗口尚未打开，下一次打开 LMS 时执行同一流程。该触发不把密码传回渲染进程，也不把密码放入 URL、任务状态或普通日志。

7. **会话判定**：启动时只把明确的认证 Cookie（如 `session`、`JSESSIONID`、`CASTGC` 和令牌 Cookie）视为有效会话，统计、语言和页面偏好 Cookie 不会阻止自动登录。

8. **旧凭据迁移提示**：如果历史加密文件无法由当前 Windows 加密上下文解密，设置页只显示“请重新输入并保存”，不回显、导出或记录旧密码；重新保存后覆盖为当前安全存储格式。

## 当前实现状态

- 主进程读取安全凭据并执行自动登录；渲染进程不再读取密码。
- 自动登录只在 LMS 和上述精确的 XJTU 统一认证页面生效，已加入页签切换、延迟表单重试、保存凭据后即时重试和同 URL 单次提交保护。
- 已增加脱敏导航追踪（只保留 origin、path、状态和时间），并监听 `will-navigate`、`will-redirect`、主框架导航和页内导航。
- 已增加 LMS 页面可读性校验；仅 Cookie 或进入一网通办不能显示“已登录”。
- 已增加受限的官方安全回跳按钮判断和“重新打开 LMS”入口；未找到严格目标时转人工。
- `test/lms-auto-login.test.mjs` 覆盖安全边界、门户识别、LMS 回跳和安全确认脚本；桌面设置、服务器和全量测试用于回归。

## 完成条件

源码检查、专项测试和全量测试通过后，将最新 `desktop/` 与 `src/desktop/` 同步到 `dist/win-unpacked` 和 `dist/inno-build/win-unpacked`，再启动新版 EXE 做一次真实 LMS 登录验收。密码、账号和 API Key 不写入代码、测试、日志或交付说明。

## 2026-11-17 验收记录

- 使用 `dist/auth-build/win-unpacked/XJTU Course PDF.exe` 启动真实 Electron 窗口。
- 保存的加密凭据由主进程自动读取并填入统一认证页面；修复后的脚本选择语义明确的登录按钮，不再提交前置 GET 表单。
- 脱敏链路确认：`identity1.xjtu.edu.cn` → `login.xjtu.edu.cn` → `identity1.xjtu.edu.cn/broker/cas-client/endpoint` → `lms.xjtu.edu.cn/user/courses`。
- 实际最终状态为 `lms-returned`；`scanLms()` 读取到 9 门课程，`scanLmsAll()` 完成 1 页扫描并返回 `complete: true`。
- 实际一网通办回跳 `ywtb.xjtu.edu.cn/main.html` 被识别为 `authenticated-but-not-returned`，重新打开 LMS 后可继续认证；没有把门户页判定为登录成功。
- `npm run check`：124 个源码文件通过；`npm test`：646 项通过、8 项可选宿主测试跳过、0 项失败。
- 四个打包目录中的 `src/desktop/lms-auto-login.mjs` SHA-256 与源码一致；临时隔离凭据副本已删除。
