# Third-party integration notices

This project is licensed under Apache-2.0. The following upstream projects were audited for selective integration. Their source is not copied wholesale into this repository.

## dsh-video-storyboard

- Repository: `https://github.com/SAOS-3624/dsh-video-storyboard`
- License: Apache-2.0
- Author: SAOS-3624 and contributors
- Candidate interfaces: scan/probe/segments/frames/sheet/subtitles/transcript/audio/storyboard index.
- Integration rule: keep the upstream attribution and NOTICE/CREDITS information when adapting implementation details; modified files must identify the change.
- Dependency rule: do not add the optional `@deepseek-ai/dsh-tools` peer dependency to the desktop runtime. Use the existing Node and FFmpeg runtime unless a later feature explicitly needs the peer host.

## XJTU-PPT-Capture-Extension

- Repository: `https://github.com/MeowSaint/XJTU-PPT-Capture-Extension`
- License: MIT
- Copyright: MeowSaint and contributors
- Candidate interfaces: `batch.js` course discovery/retry state, `course.js` lesson metadata, `media.js` video discovery and frame comparison, `scanner.js` frame capture, `pdf.js` single/course export, and `disk-cache.js` session cleanup.
- Integration rule: retain the MIT copyright and permission notice and the upstream `THIRD_PARTY_NOTICES.md` obligations for any adapted source.
- Dependency rule: do not add the browser-only extension stack (`playwright`, `sharp`, `pdf-lib`) to the Electron runtime by default. Reuse the current FFmpeg/OCR/PDF path first; add a dependency only after a measured gap and a packaging test.

## Local adaptation boundary

- The desktop app remains the single owner of LMS authentication, job state, cache/output directories, lesson manifests, retry/skip semantics, and course merging.
- Upstream algorithms are introduced through small adapters under `src/course` and `src/storyboard`; no second state database or second PDF output format is introduced.
- Every adapted algorithm must have a focused test and a provenance field in the intermediate manifest.

The full license texts shipped with the Windows build are in
`THIRD_PARTY_LICENSES/`. The NSIS packaging script copies that directory into
the packaged app, including when an offline rebuild uses an existing
`win-unpacked` directory.
