import { getRuntimeJs } from './assets.mjs';

let runtimeSource = null;

export function getRuntimeSource() {
  if (runtimeSource === null) runtimeSource = getRuntimeJs();
  return runtimeSource;
}

/**
 * Serialises a fingerprint config into the injectable script.
 *
 * The config is embedded as a JSON literal so that the page never sees a
 * global object it could read or tamper with.
 */
export function buildInjection(cfg) {
  const source = getRuntimeSource();
  if (!source.includes('__AD_CFG__')) {
    throw new Error('injection template is missing the __AD_CFG__ placeholder');
  }
  const json = JSON.stringify(cfg);
  const out = source.replace('__AD_CFG__', () => json);
  // A leftover placeholder means the substitution hit a comment or a string
  // instead of the code, which would break the script at document_start.
  if (out.includes('__AD_CFG__')) {
    throw new Error('injection template contains more than one __AD_CFG__ occurrence');
  }
  return out;
}
