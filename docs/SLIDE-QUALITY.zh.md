# 动画课件：如何选页，以及如何复测

适用版本：0.6.10 源码及对应 Windows 便携包。两种新策略均为实验选项，**默认仍为传统采样**。以下数据来自 2026-12-22 的本地实验，基线为 [`adaae31`](https://github.com/xunju/xjtu-course/commit/adaae31f8b3332a6f8efb1aa865f990928aaae3c)，不是把旧版的页数当成标准答案。

## 先用一节课试一下

1. 在 **设置 → 画面处理策略** 选择策略，保存设置，再启动新任务。选择画面稳定、课件占主要区域的视频轨。已导出的 PDF 不会自动重做。
2. 逐条出现的标题、文字和图片，选 **智能精简**（`smart`）。比如「标题 → 标题＋第一条 → 标题＋两条」优先导出最后一张；数字替换、删除或覆盖原内容则尽量分别保留。
3. 需要中间推导、提问和揭晓答案分别成页，选 **保留各稳定步骤**（`full`）。它不做内容包含合并，但仍会去掉相同画面的重复出现和部分转场，并非逐帧截图。非常短的画面可能落在两次采样之间，可先缩短采样间隔。
4. 需要找回中间图，在已完成课次的 **页面校对** 中找“渐进动画，已保留后续完整页”，点 **恢复**，再导出原比例或 A4 PDF。**恢复全部已排除页面** 也会恢复手动排除的页面。整课合并前请先导出校对结果。

请保留课次输出目录中的 `course.json` 和 `scan/`。智能精简合并掉的稳定图保存在本地，不依赖原始视频；未采到的画面、被识别为过渡的画面不能靠这些图片恢复。要按时间回看或补截，仍需要视频缓存。只保留 PDF 无法恢复中间图。

本地视频使用 `node bin/course-ppt.mjs input.mp4 --out ./output/smart --page-mode smart --ocr`。可换成 `full` 或 `legacy`，不同策略请使用不同的空输出目录。LMS 批处理入口 `bin/xjtu-course-batch.mjs` 对应参数为 `--strategy`。显式 Storyboard 时间点优先，不会再由智能选页过滤。

## 为什么不直接调低变化阈值

在一个单独的 7 状态合成预实验中，全局变化阈值从 0.03 降到 0.005、0.001，原扫描器分别命中 3、4、6 个目标；最后一档又抓到了 6 张淡入过程图。它不能同时消除过渡页和保护小改动。预实验不计入下表。

- **先选图再 OCR**：用 480×270 彩色检测图比较局部变化，固定起始参照以免慢速淡入被忽略。利用相邻状态识别淡入、移动光标、飞入和连续笔迹；保留末尾没有下一次翻页的状态。最近 32 个状态中的重复画面记录为回访。
- **保守合并**：`smart` 只尝试合并相邻的、在空白背景上增加内容的状态。已有笔画附近的小符号、替换和高亮需要保留；轻移图片另做局部配准和内部误差检查。先前状态记录到 `alternatives`，校对时默认排除。`full` 跳过该合并。两者都不再套用传统全页相似度聚类。
- **讲师小窗**：默认检测区域且有 FFmpeg 时，用开头约 4.5 秒寻找黑色侧栏上边界固定、有纹理和持续运动的小型 16:9 画面。逐帧复核布局，不满足条件就不遮挡。遮挡仅用于检测，PDF 仍保留原画面。`--crop x,y,w,h` 自行指定检测区域会禁用自动小窗识别；`--roi` 指定屏幕四角时导出透视校正画面。
- **输出**：RapidOCR 在新策略中仅将检测长边限制到 960，识别使用原图区域。默认最多识别 24 帧，跳过文本不等于删页。PDF 复用 RGB JPEG 数据，按页读取、核对页数后原子替换。缓存清理前审计也检查中间图是否存在。

## 质量结果

### 公开讲座：不手工框选检测区域

使用 FOSDEM 2022 两场讲座的四个片段，共约 22 分钟。每场分别从 15 秒、615 秒处取约 300 秒、360 秒。前两段的基线与 `smart` 开启 OCR，后两段及 `full` 仅测图像；`smart` 也单独跑过四段无 OCR 导出，结果一致。所有评分均检查**实际 PDF 中的图像**。

| 片段 | 基线命中 | 智能精简命中 | 保留各稳定步骤命中 |
|---|---:|---:|---:|
| Unicode，前段 | 6/12 | 12/12 | 14/14 |
| Feature Flags，前段 | 6/7 | 7/7 | 7/7 |
| Unicode，后段 | 1/12 | 12/12 | 15/15 |
| Feature Flags，后段 | 4/4 | 4/4 | 4/4 |
| 合计 | **17/35** | **35/35** | **40/40** |

- 基线实际输出 18 页，其中 1 页为非目标中间图。基线命中 1/4 个动画终态、6/20 个关键变化；新策略均命中 4/4 和 20/20。`smart` 的 5 张中间图可恢复，`full` 将它们直接放入 PDF。两种新策略各自没有额外页、未识别页或顺序错误。
- 另一次对照使用手工标出的课件区做检测，基线为 18/35、`smart` 为 35/35，不能与默认区域的基线混用。早期 `smart` 忽略了讲师小窗的影响，两个约 30 秒的片段产生 24、35 个候选，加入小窗处理后是 1、3 个。
- 标注中的 `holdout` 是同一场讲座的另一时间段。小窗适配时已检查过这些片段的布局，因此**不是全流程独立盲测**。没有使用西交 LMS 私有录播；以上结果不能外推为所有课程都能完整识别。

### 编码合成视频与中文 OCR

| 测试（1280×720、0.3 秒） | 命中目标 | 完整终态 | 关键变化 | 额外页 / 未识别页 |
|---|---:|---:|---:|---:|
| 原基线、当前 `legacy` | 4/13 | 2/5 | 2/8 | 5 / 1 |
| `smart` | 13/13 | 5/5 | 8/8 | 0 / 0 |
| `full` | 20/20 | 5/5 | 8/8 | 0 / 0 |

合成场景包括逐行文字、图片新增和替换、淡入、指针、水印、数字、公式、笔迹、短页、黑屏、深色背景、回访和尾页。`smart` 分别改变宽度至 960、1920 或将间隔改为 0.1、1 秒时也都命中 13/13；不是所有参数组合的穷举。在没有视频缓存的情况下，用独立桌面服务恢复 7 张中间图，校对 PDF、图片 ZIP、整课 PDF 和思源素材中的 20 张图均与预期顺序及 JPEG 数据一致，原 PDF 仍为 13 页。

中文视频中，基线仅留下标题，`smart` 命中 5/5 页、18/18 个短语，`full` 命中 8/8 页、24/24 个短语。`x=2 → x=-2 → x=-3` 的三种画面和 OCR 文本均保留。另一组 40 道公式、每道两步的测试中，`smart` 保留 40/40 个终态和 40 张可恢复图；识别 24 页，另 16 页标记跳过 OCR，PDF 顺序正确，最大局部误差为 6。

### 计分方法与边界

[标注文件](../scripts/fixtures/lecture-labels.json) 包含输入校验值、稳定状态起点、可省略的中间图、终态和关键变化。通过单独的 5 fps 画面检查确定区间。评分器从原视频解码区间中点，比较 PDF 图片与各参考图的课件区域，使用灰度绝对差的 12×12 局部均值最大值。阈值为 24；公开讲座四段内各自最近的两张参考图相距至少 79。标注区域用于**评分**，不作为默认扫描器的输入。

命中数是出现过的不同目标数。重复出现同一目标或出现不需要的中间图都算额外页，不能唯一匹配的讲座图片计作未识别页。合成视频用生成时的参考图，忽略顶部时间戳，按最小误差匹配。`--check` 要求完整、有序、无多余页。没有把漏页换成低重复率，也没有按 OCR 文本相似度给图片打分。

当课件边缘恰有小字、讲师遮挡正文、画面晃动、视频嵌在课件里、复杂图表大幅移动或内容极短时，仍可能漏选或多选。若侧栏本身是教学内容，应手工指定检测区域。小字 OCR 和公式识别也可能不准确，请以画面为准。

## 耗时

Windows x64、i9-13900H、Node.js 24.19.0、Python 3.12.7、FFmpeg 7.1.1、`requirements.txt` 的新装环境。无手工框选，固定工作线程参数为 2、OCR 上限为 24，关闭 ASR 和远程摘要。每组交替先后顺序，各跑三次，包括扫描、OCR、PDF、本地文本占位及审计，不含下载、评分与 EXE 解压。每轮校验输入和代码指纹；同一组同一策略的三次 PDF 图片及 OCR 文本哈希一致，18 次均无 OCR 错误或跳过。

| 视频 | 基线三次 / 秒 | smart 三次 / 秒 | 中位数变化 |
|---|---|---|---:|
| Unicode 前段 | 44.535 / 36.503 / 35.907 | 45.207 / 46.612 / 44.018 | 36.503 → 45.207（+23.84%） |
| Feature Flags 前段 | 36.401 / 35.040 / 35.117 | 40.335 / 38.655 / 38.715 | 35.117 → 38.715（+10.25%） |
| 合成动画 | 32.794 / 36.120 / 38.480 | 28.965 / 37.366 / 34.198 | 36.120 → 34.198（−5.32%） |

三个样本的全流程中位数增幅均未超过本次设定的 30% 上限。**单看扫描，三组都更慢**。两个讲座片段扫描中位数分别从 11.683、11.792 秒升至 18.021、20.062 秒。全流程还取决于候选数量、文字密度和 OCR 缩放；不能据此保证长课处理时间。

## 复测

先按 [源码运行说明](../README.md#从源码运行) 安装环境。在仓库根目录执行下列 PowerShell 命令。使用未占用的新目录，基线保持只读；不要把测试数据提交到仓库。

```powershell
git worktree add --detach ../slide-baseline adaae31f8b3332a6f8efb1aa865f990928aaae3c
$env:PYTHON = (Resolve-Path .ocr-venv\Scripts\python.exe).Path
$env:PYTHONUTF8 = '1'
$env:DSH_ASR_ENABLED = '0'
$env:COURSE_SUMMARY_ENDPOINT = ''
& $env:PYTHON scripts/benchmark-slides.py --mode original --repo ../slide-baseline --out ../result-original
& $env:PYTHON scripts/benchmark-slides.py --mode smart --out ../result-smart --check
& $env:PYTHON scripts/benchmark-slides.py --mode full --out ../result-full --check
node scripts/check-slide-review.mjs ../result-smart/export
& $env:PYTHON scripts/check-ocr-budget.py --out ../result-budget
& $env:PYTHON scripts/compare-slide-runs.py ../result-smart/test.mp4 --baseline ../slide-baseline --out ../time-synthetic --rounds 3
```

中文复测需要思源黑体简体中文字体，默认使用便携运行时中的 `runtime/fonts/NotoSansCJKsc-Regular.otf`，也可用 `--font` 指向本地文件：

```powershell
& $env:PYTHON scripts/benchmark-chinese-slides.py --baseline ../slide-baseline --out ../result-zh --full
```

公开讲座原始 MP4 来自 FOSDEM 活动页的 **Video recording (mp4)**。仓库不分发录播、课件图片或课次缓存。

| 来源 | 原始文件 SHA-256 |
|---|---|
| [Messing with unicode](https://archive.fosdem.org/2022/schedule/event/python_unicode/) | `c5263967ba1ebd66e93915d9eae4e3061785aca3bfa6e694c42bb54c6cbb28f3` |
| [Implementing and managing feature flags](https://archive.fosdem.org/2022/schedule/event/python_feature_flags/) | `c1c39b8b309d319571b495ec26f87ccea43ee14b91634b3a5bd4e76aca81a5ed` |

将文件放在仓库旁边的 `lectures/`，保留原文件名。下面以第一段为例。另三段的 `offset`、`duration` 和键名见标注文件。`-c:v copy` 按关键帧切片，实际时长会稍长；不同 FFmpeg 版本或封装元数据可能使 MP4 校验值变化，不应直接替换哈希绕过检查。

```powershell
ffmpeg -n -ss 15 -i ../lectures/python_unicode.mp4 -t 300 -an -c:v copy ../lectures/python_unicode-cut.mp4
$video = '../lectures/python_unicode-cut.mp4'
$labels = 'scripts/fixtures/lecture-labels.json'
& $env:PYTHON scripts/compare-slide-runs.py $video --baseline ../slide-baseline --out ../time-unicode --rounds 3
& $env:PYTHON scripts/score-lecture.py $video ../time-unicode/0-baseline/course.pdf $labels python_unicode
& $env:PYTHON scripts/score-lecture.py $video ../time-unicode/0-smart/course.pdf $labels python_unicode --check --contact ../time-unicode/check.jpg
node bin/course-ppt.mjs $video --out ../full-unicode --page-mode full
& $env:PYTHON scripts/score-lecture.py $video ../full-unicode/course.pdf $labels python_unicode --full --check
```

用 `--smart-first` 调换首轮顺序（Feature Flags 前段使用此参数）。计时目录保留 `inputs.json`、各轮 `timing.json` 和 `medians.json`。复测结束后在新终端启动日常任务，以免沿用禁用 ASR 的实验设置。
