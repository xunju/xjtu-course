export const LMS_ORIGIN = 'https://lms.xjtu.edu.cn';
export const XJTU_CAS_ORIGINS = Object.freeze([
  'https://login.xjtu.edu.cn',
  'https://identity1.xjtu.edu.cn',
]);
export const XJTU_PORTAL_ORIGINS = Object.freeze([
  'https://one.xjtu.edu.cn',
  'https://ywtb.xjtu.edu.cn',
]);
const TRUSTED_ORIGINS = Object.freeze([LMS_ORIGIN, ...XJTU_CAS_ORIGINS]);

const LMS_RETURN_PATH = /^\/(?:user\/courses|course\/\d+\/(?:lesson|learning-activity))\/?$/;
const IDENTITY_BROKER_PATH = /^\/auth\/realms\/xjtu\/broker\/cas-client\/endpoint\/?$/;

const USER_SELECTORS = [
  'input[autocomplete="username"]',
  'input[name="username"]',
  'input[name="userName"]',
  'input[name="account"]',
  'input[id*="username" i]',
  'input[id*="account" i]',
  'input[id*="student" i]',
  'input[type="text"]',
];
const PASSWORD_SELECTORS = [
  'input[autocomplete="current-password"]',
  'input[type="password"]',
  'input[name="password"]',
  'input[id*="password" i]',
];
const SUBMIT_SELECTORS = [
  'button[type="submit"]',
  'input[type="submit"]',
  'button',
  '[role="button"]',
];

export function isLmsOrigin(value) {
  try { return new URL(String(value)).origin === LMS_ORIGIN; } catch { return false; }
}

export function isLmsReturnUrl(value) {
  try {
    const url = new URL(String(value));
    return url.origin === LMS_ORIGIN && LMS_RETURN_PATH.test(url.pathname);
  } catch { return false; }
}

export function isXjtuPortalUrl(value) {
  try { return XJTU_PORTAL_ORIGINS.includes(new URL(String(value)).origin); } catch { return false; }
}

export function classifyLoginLocation(value) {
  try {
    const url = new URL(String(value));
    if (isLmsReturnUrl(url.href)) return 'lms';
    if (isXjtuPortalUrl(url.href)) return 'portal';
    if (isTrustedLoginOrigin(url.href)) return 'sso';
    return 'other';
  } catch { return 'other'; }
}

export function isTrustedLoginOrigin(value) {
  try {
    const url = new URL(String(value));
    if (!TRUSTED_ORIGINS.includes(url.origin)) return false;
    if (url.origin === LMS_ORIGIN) return true;
    if (url.origin === 'https://login.xjtu.edu.cn') return url.pathname === '/cas/login';
    return url.pathname === '/auth/realms/xjtu/' || url.pathname.startsWith('/auth/realms/xjtu/');
  } catch { return false; }
}

export function hasUsableCredential(credential) {
  return Boolean(String(credential?.studentId || '').trim() && String(credential?.password || ''));
}

export function buildAutoLoginScript(credential) {
  if (!hasUsableCredential(credential)) return null;
  const studentId = JSON.stringify(String(credential.studentId).trim());
  const password = JSON.stringify(String(credential.password));
  return `(() => {
    const trustedOrigins = ${JSON.stringify(TRUSTED_ORIGINS)};
    const trustedPath = (url) => url.origin === ${JSON.stringify(LMS_ORIGIN)}
      || (url.origin === 'https://login.xjtu.edu.cn' && url.pathname === '/cas/login')
      || (url.origin === 'https://identity1.xjtu.edu.cn' && url.pathname.startsWith('/auth/realms/xjtu/'));
    if (!trustedOrigins.includes(location.origin) || !trustedPath(location)) return { status: 'manual-required', reason: 'outside-origin' };
    const studentId = ${studentId};
    const password = ${password};
    const visible = (node) => {
      if (!node || node.disabled) return false;
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    };
    const text = (document.body?.innerText || '').toLowerCase();
    const fields = [...document.querySelectorAll('input, textarea, select')].filter(visible);
    const verificationField = fields.find((field) => /captcha|verify|verification|验证码|校验码|动态码|短信码|otp|mfa/.test([field.name, field.id, field.placeholder, field.getAttribute('aria-label')].join(' ').toLowerCase()));
    const verificationWidget = [...document.querySelectorAll('[id*="captcha" i], [class*="captcha" i], [id*="verify" i], [class*="verify" i], img[alt*="captcha" i], img[alt*="验证码"], canvas[id*="captcha" i], canvas[class*="captcha" i], iframe[src*="captcha" i], iframe[src*="verify" i]')].some(visible);
    const hasCaptcha = Boolean(verificationField || verificationWidget) || /验证码|安全验证|人机验证|图形验证|滑块/.test(text);
    const hasSecondFactor = /二次验证|多因素|短信验证码|手机验证码|动态口令|一次性密码|multi[- ]?factor|two[- ]?factor|one[- ]?time password|\\botp\\b|authenticator/.test(text);
    if (hasCaptcha || hasSecondFactor) return { status: 'manual-required', reason: hasCaptcha ? 'captcha' : 'second-factor' };
    const pick = (selectors) => {
      for (const selector of selectors) {
        const node = document.querySelector(selector);
        if (node && !node.disabled && node.offsetParent !== null) return node;
      }
      return null;
    };
    const casPasswordTab = [...document.querySelectorAll('li,button,[role="tab"],a,div')]
      .find((node) => visible(node) && (node.innerText || '').trim() === '账号密码登录');
    const user = pick(${JSON.stringify(USER_SELECTORS)}) || pick(['input[placeholder*="职工号" i]', 'input[placeholder*="学号" i]']);
    const pass = pick(${JSON.stringify(PASSWORD_SELECTORS)}) || pick(['input[placeholder*="登录密码" i]']);
    if (location.origin === 'https://login.xjtu.edu.cn' && (!user || !pass) && casPasswordTab) {
      casPasswordTab.click();
      return { status: 'switching-to-password' };
    }
    if (!user || !pass) return { status: 'manual-required', reason: 'login-form-not-found' };
    if (window.__xjtuAutoLoginSubmitted) return { status: 'already-submitted' };
    const setValue = (node, value) => {
      const setter = Object.getOwnPropertyDescriptor(node.ownerDocument.defaultView.HTMLInputElement.prototype, 'value')?.set;
      if (setter) setter.call(node, value); else node.value = value;
      node.dispatchEvent(new Event('input', { bubbles: true }));
      node.dispatchEvent(new Event('change', { bubbles: true }));
    };
    setValue(user, studentId);
    setValue(pass, password);
    const submit = [...document.querySelectorAll(${JSON.stringify(SUBMIT_SELECTORS.join(', '))})]
      .filter(visible)
      .find((node) => /登录|登陆|sign[ -]?in|log[ -]?in|submit/i.test(\`\${node.innerText || node.value || node.getAttribute('aria-label') || node.getAttribute('title') || ''}\`));
    if (submit) {
      window.__xjtuAutoLoginSubmitted = true;
      submit.click();
      return { status: 'submitted' };
    }
    const form = pass.form || user.form;
    if (form && String(form.method || 'get').toLowerCase() !== 'get') { window.__xjtuAutoLoginSubmitted = true; form.requestSubmit ? form.requestSubmit() : form.submit(); return { status: 'submitted' }; }
    return { status: 'filled' };
  })()`;
}

/**
 * Click only a narrowly defined official return action. This script refuses
 * generic confirmation, consent/authorization, captcha and second-factor
 * controls, and it requires an explicit LMS/broker destination in href.
 */
export function buildSafeContinueScript() {
  return `(() => {
    const LMS = ${JSON.stringify(LMS_ORIGIN)};
    const IDENTITY = 'https://identity1.xjtu.edu.cn';
    const lmsPath = ${LMS_RETURN_PATH.toString()};
    const brokerPath = ${IDENTITY_BROKER_PATH.toString()};
    const visible = (node) => {
      if (!node || node.disabled) return false;
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    };
    const label = (node) => String(node.innerText || node.value || node.getAttribute('aria-label') || node.getAttribute('title') || '').replace(/\\s+/g, ' ').trim();
    const forbidden = /验证码|安全验证|人机验证|滑块|短信|动态码|一次性密码|otp|mfa|授权|同意|风险|consent|authorize|grant|allow/i;
    const allowed = /^(?:继续登录|确认登录|返回应用|返回\\s*LMS|continue login|return to application|return to lms)$/i;
    const destination = (node) => {
      const href = node.getAttribute('href') || node.getAttribute('data-href') || node.getAttribute('data-url');
      if (!href) return null;
      try {
        const url = new URL(href, location.href);
        if (url.origin === LMS && lmsPath.test(url.pathname)) return url.href;
        if (url.origin === IDENTITY && brokerPath.test(url.pathname)) return url.href;
      } catch {}
      return null;
    };
    if (window.__xjtuAutoContinueClicked) return { status: 'already-clicked' };
    const nodes = [...document.querySelectorAll('a[href],button,[role="button"]')].filter(visible);
    for (const node of nodes) {
      const text = label(node);
      if (!allowed.test(text) || forbidden.test(text)) continue;
      const href = destination(node);
      if (!href) continue;
      window.__xjtuAutoContinueClicked = true;
      node.click();
      return { status: 'clicked', target: href.replace(/[?#].*$/, '') };
    }
    return { status: 'manual-required', reason: 'safe-return-not-found' };
  })()`;
}

export function classifyAutoLoginResult(result) {
  const status = String(result?.status || 'unknown');
  if (status === 'submitted' || status === 'already-submitted') return { status: 'submitted' };
  if (status === 'switching-to-password') return { status: 'retry', reason: 'switching-to-password' };
  if (status === 'filled') return { status: 'manual-required', reason: 'submit-control-not-found' };
  if (status === 'manual-required') return { status, reason: String(result?.reason || 'unknown') };
  return { status: 'manual-required', reason: 'unknown' };
}

export function classifySafeContinueResult(result) {
  const status = String(result?.status || 'unknown');
  if (status === 'clicked' || status === 'already-clicked') return { status: 'clicked' };
  if (status === 'manual-required') return { status, reason: String(result?.reason || 'unknown') };
  return { status: 'manual-required', reason: 'unknown' };
}
