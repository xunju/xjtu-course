import test from 'node:test';
import assert from 'node:assert/strict';
import { LMS_ORIGIN, XJTU_CAS_ORIGINS, XJTU_PORTAL_ORIGINS, isLmsOrigin, isLmsReturnUrl, isXjtuPortalUrl, classifyLoginLocation, isTrustedLoginOrigin, hasUsableCredential, buildAutoLoginScript, classifyAutoLoginResult, buildSafeContinueScript, classifySafeContinueResult } from '../src/desktop/lms-auto-login.mjs';

test('LMS auto login is restricted to the LMS origin', () => {
  assert.equal(LMS_ORIGIN, 'https://lms.xjtu.edu.cn');
  assert.equal(isLmsOrigin('https://lms.xjtu.edu.cn/user/courses#/'), true);
  assert.equal(isLmsOrigin('http://lms.xjtu.edu.cn/user/courses'), false);
  assert.equal(isLmsOrigin('https://cas.xjtu.edu.cn/login'), false);
  assert.equal(isLmsOrigin('https://lms.xjtu.edu.cn.evil.example/'), false);
  assert.equal(isLmsOrigin('https://identity1.xjtu.edu.cn/auth/realms/xjtu/'), false);
  assert.equal(isLmsOrigin('https://identity.xjtu.edu.cn/auth/realms/xjtu/'), false);
  assert.equal(isLmsOrigin('https://identity1.xjtu.edu.cn.evil.example/'), false);
  assert.equal(isLmsOrigin('https://cas.xjtu.edu.cn/login'), false);
});

test('automatic credential use allows only the exact LMS and XJTU SSO pages', () => {
  assert.deepEqual(XJTU_CAS_ORIGINS, ['https://login.xjtu.edu.cn', 'https://identity1.xjtu.edu.cn']);
  assert.equal(isTrustedLoginOrigin('https://lms.xjtu.edu.cn/user/courses#/'), true);
  assert.equal(isTrustedLoginOrigin('https://login.xjtu.edu.cn/cas/login'), true);
  assert.equal(isTrustedLoginOrigin('https://identity1.xjtu.edu.cn/auth/realms/xjtu/protocol/openid-connect/auth?client_id=lms'), true);
  assert.equal(isTrustedLoginOrigin('https://login.xjtu.edu.cn/cas/login?service=https%3A%2F%2Flms.xjtu.edu.cn'), true);
  assert.equal(isTrustedLoginOrigin('https://login.xjtu.edu.cn/cas/login/extra'), false);
  assert.equal(isTrustedLoginOrigin('https://login.xjtu.edu.cn/'), false);
  assert.equal(isTrustedLoginOrigin('https://identity2.xjtu.edu.cn/auth/realms/xjtu/'), false);
  assert.equal(isTrustedLoginOrigin('https://identity1.xjtu.edu.cn/evil'), false);
  assert.equal(isTrustedLoginOrigin('https://login.xjtu.edu.cn.evil.example/cas/login'), false);
});

test('login success requires an LMS return page and portal pages remain pending', () => {
  assert.deepEqual(XJTU_PORTAL_ORIGINS, ['https://one.xjtu.edu.cn', 'https://ywtb.xjtu.edu.cn']);
  assert.equal(isLmsReturnUrl('https://lms.xjtu.edu.cn/user/courses#/'), true);
  assert.equal(isLmsReturnUrl('https://lms.xjtu.edu.cn/course/123/lesson#/'), true);
  assert.equal(isLmsReturnUrl('https://lms.xjtu.edu.cn/login'), false);
  assert.equal(isXjtuPortalUrl('https://one.xjtu.edu.cn/'), true);
  assert.equal(isXjtuPortalUrl('https://ywtb.xjtu.edu.cn/main.html#/Index'), true);
  assert.equal(classifyLoginLocation('https://one.xjtu.edu.cn/'), 'portal');
  assert.equal(classifyLoginLocation('https://lms.xjtu.edu.cn/user/courses#/'), 'lms');
  assert.equal(classifyLoginLocation('https://login.xjtu.edu.cn/cas/login'), 'sso');
});

test('auto login requires both a student id and a remembered password', () => {
  assert.equal(hasUsableCredential(null), false);
  assert.equal(hasUsableCredential({ studentId: '  ', password: 'secret' }), false);
  assert.equal(hasUsableCredential({ studentId: '123', password: '' }), false);
  assert.equal(hasUsableCredential({ studentId: '123', password: 'secret' }), true);
  assert.equal(buildAutoLoginScript({ studentId: '123', password: '' }), null);
});

test('generated login script supports common fields and verification handoff', () => {
  const script = buildAutoLoginScript({ studentId: '123', password: 'secret' });
  assert.match(script, /autocomplete/);
  assert.match(script, /current-password/);
  assert.match(script, /验证码/);
  assert.match(script, /二次验证/);
  assert.match(script, /requestSubmit/);
  assert.match(script, /location\.origin/);
  assert.match(script, /switching-to-password/);
  assert.match(script, /login\.xjtu\.edu\.cn/);
  assert.match(script, /__xjtuAutoLoginSubmitted/);
  assert.match(script, /querySelectorAll\(.*button/);
  assert.match(script, /method \\|\\| 'get'/);
  assert.match(script, /!== 'get'/);
  assert.doesNotMatch(script, /querySelectorAll\([^)]*, img, canvas, iframe/);
  assert.doesNotMatch(script, /location\.(assign|replace)|window\.open/);
  assert.doesNotMatch(script, /console\.(log|error|warn)/);
  assert.doesNotThrow(() => new Function(script));
});

test('automatic login results classify unknown or verification states as manual', () => {
  assert.deepEqual(classifyAutoLoginResult({ status: 'submitted' }), { status: 'submitted' });
  assert.deepEqual(classifyAutoLoginResult({ status: 'already-submitted' }), { status: 'submitted' });
  assert.deepEqual(classifyAutoLoginResult({ status: 'filled' }), { status: 'manual-required', reason: 'submit-control-not-found' });
  assert.deepEqual(classifyAutoLoginResult({ status: 'manual-required', reason: 'captcha' }), { status: 'manual-required', reason: 'captcha' });
  assert.deepEqual(classifyAutoLoginResult({ status: 'switching-to-password' }), { status: 'retry', reason: 'switching-to-password' });
  assert.deepEqual(classifyAutoLoginResult({}), { status: 'manual-required', reason: 'unknown' });
});

test('safe continuation script is constrained to explicit LMS return links', () => {
  const script = buildSafeContinueScript();
  assert.match(script, /继续登录/);
  assert.match(script, /确认登录/);
  assert.match(script, /返回应用/);
  assert.match(script, /授权/);
  assert.match(script, /lmsPath/);
  assert.match(script, /brokerPath/);
  assert.doesNotThrow(() => new Function(script));
  assert.deepEqual(classifySafeContinueResult({ status: 'clicked' }), { status: 'clicked' });
  assert.deepEqual(classifySafeContinueResult({ status: 'manual-required', reason: 'safe-return-not-found' }), { status: 'manual-required', reason: 'safe-return-not-found' });
});
