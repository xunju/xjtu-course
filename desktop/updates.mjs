const repository = 'xunju/xjtu-course';
const releasePrefix = 'https://github.com/' + repository + '/releases/tag/';

export function compareVersions(a, b) {
  const parse = (value) => {
    const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(value));
    if (!match) throw new Error('版本号格式无效');
    return { numbers: match.slice(1, 4).map(Number), prerelease: match[4] };
  };
  const left = parse(a); const right = parse(b);
  for (let i = 0; i < 3; i++) if (left.numbers[i] !== right.numbers[i]) return left.numbers[i] > right.numbers[i] ? 1 : -1;
  if (!left.prerelease && right.prerelease) return 1;
  if (left.prerelease && !right.prerelease) return -1;
  if (left.prerelease === right.prerelease) return 0;
  const first = left.prerelease.split('.'); const second = right.prerelease.split('.');
  for (let i = 0; i < Math.max(first.length, second.length); i++) {
    if (first[i] === undefined) return -1;
    if (second[i] === undefined) return 1;
    if (first[i] === second[i]) continue;
    const numericA = /^\d+$/.test(first[i]); const numericB = /^\d+$/.test(second[i]);
    if (numericA && numericB) return Number(first[i]) > Number(second[i]) ? 1 : -1;
    if (numericA !== numericB) return numericA ? -1 : 1;
    return first[i] > second[i] ? 1 : -1;
  }
  return 0;
}

export function trustedReleaseUrl(value) {
  const url = new URL(String(value));
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port || url.username || url.password || !url.href.startsWith(releasePrefix) || !url.pathname.slice(new URL(releasePrefix).pathname.length)) throw new Error('更新地址不属于本项目的正式发布页');
  return url.href;
}

export async function checkForDesktopUpdate(currentVersion, { fetchImpl = fetch } = {}) {
  compareVersions(currentVersion, currentVersion);
  const response = await fetchImpl('https://api.github.com/repos/' + repository + '/releases/latest', {
    headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'XJTU-Course-PDF' },
    signal: AbortSignal.timeout(10000), redirect: 'error',
  });
  if (response.status === 404) return { currentVersion, available: false, reason: '尚无正式桌面版本发布' };
  if (!response.ok) throw new Error('检查更新失败（HTTP ' + response.status + '），可以稍后重试');
  const release = await response.json();
  if (release.draft || release.prerelease) return { currentVersion, available: false, reason: '当前没有新的稳定版' };
  const newer = compareVersions(release.tag_name, currentVersion) > 0;
  const version = release.tag_name.replace(/^v/, '');
  const assets = release.assets || [];
  const setup = assets.find((asset) => asset.name === `XJTU-Course-PDF-Setup-${version}.exe`);
  const portable = assets.find((asset) => asset.name === `XJTU-Course-PDF-${version}-portable.exe`);
  const desktopAsset = setup || portable;
  if (!desktopAsset) return { currentVersion, available: false, latestVersion: version, reason: '发布页尚未提供该版本的 Windows 桌面程序' };
  const releaseUrl = trustedReleaseUrl(release.html_url);
  return { currentVersion, latestVersion: version, available: newer, releaseUrl, installerName: desktopAsset.name, publishedAt: release.published_at,
    sha256: /^sha256:[0-9a-f]{64}$/i.test(desktopAsset.digest || '') ? desktopAsset.digest.slice(7) : null,
    reason: newer ? '发现新版本，请在结束当前任务后下载新版程序' : '当前已是正式桌面版本' };
}
