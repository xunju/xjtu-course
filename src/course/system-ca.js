/**
 * Trust the operating system's certificate store in addition to Node's
 * bundled Mozilla roots.
 *
 * Electron (Chromium) validates HTTPS with the Windows certificate store, but
 * Node only uses its bundled roots. Proxies and security software that
 * inspect HTTPS (Clash/Verge MITM, campus gateways, antivirus "HTTPS scan")
 * install their own root in Windows. The browser then works while every Node
 * request fails with SELF_SIGNED_CERT_IN_CHAIN. Adding the system roots makes
 * the backend trust exactly what the browser already trusts.
 */
import tls from 'node:tls';

export function trustSystemCertificates({ env = process.env, tlsImpl = tls, allowedFlags = process.allowedNodeEnvironmentFlags } = {}) {
  const result = { applied: false, inherited: false, count: 0 };
  try {
    if (typeof tlsImpl.getCACertificates === 'function' && typeof tlsImpl.setDefaultCACertificates === 'function') {
      const system = tlsImpl.getCACertificates('system');
      if (system.length) {
        tlsImpl.setDefaultCACertificates([...new Set([...tlsImpl.getCACertificates('default'), ...system])]);
        result.applied = true;
        result.count = system.length;
      }
    }
  } catch (error) {
    result.error = String(error?.message ?? error);
  }
  // Child Node processes (transcription, batch runner) inherit NODE_OPTIONS.
  // Only add the flag when this runtime accepts it, otherwise Node would
  // refuse to start the children.
  if (allowedFlags?.has?.('--use-system-ca') && !/(?:^|\s)--use-system-ca(?:\s|$)/.test(String(env.NODE_OPTIONS || ''))) {
    env.NODE_OPTIONS = [env.NODE_OPTIONS, '--use-system-ca'].filter(Boolean).join(' ');
    result.inherited = true;
  }
  return result;
}
