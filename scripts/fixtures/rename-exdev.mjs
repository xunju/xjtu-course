// Fault injection for child-process integration tests, never production.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const original = fs.promises.rename;
fs.promises.rename = async (source, destination) => {
  if (/\.(?:tmp|part)$/.test(String(source))) {
    throw Object.assign(new Error('simulated redirected-folder rename'), { code: 'EXDEV' });
  }
  return original(source, destination);
};
syncBuiltinESMExports();
