/*
 * Anti-detect injection runtime.
 *
 * Runs at document_start in the main world, before any page script, in every
 * frame and worker. The build step substitutes the config placeholder below
 * with a JSON literal so the page never sees a config object it could read.
 */
(() => {
  'use strict';

  const CFG = __AD_CFG__;
  if (!CFG || typeof CFG !== 'object') return;

  const W = typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : globalThis;
  const HAS_DOCUMENT = typeof document !== 'undefined';

  /* ------------------------------------------------------------------ *
   * Native masking (stack-clean, no Proxy.apply frame leak)
   * ------------------------------------------------------------------ */

  const fakeSource = (() => {
    try {
      const sym = Symbol.for('__ad_fn_src');
      const root = W.top || W;
      let map = root.Reflect[sym];
      if (!map) {
        map = new WeakMap();
        Object.defineProperty(root.Reflect, sym, {
          value: map,
          enumerable: false,
          configurable: true,
          writable: false,
        });
      }
      return map;
    } catch {
      return new WeakMap();
    }
  })();
  const realToString = Function.prototype.toString;

  function stripOwnFrame(err, depth = 1) {
    try {
      if (err && typeof err.stack === 'string') {
        const lines = err.stack.split('\n');
        if (lines.length > 2) {
          lines.splice(1, Math.min(depth, lines.length - 2));
          err.stack = lines.join('\n');
        }
      }
    } catch {
      /* ignore */
    }
    return err;
  }

  const toStringHolder = {
    toString() {
      const fake = fakeSource.get(this);
      if (typeof fake === 'string') return fake;
      try {
        return Reflect.apply(realToString, this, arguments);
      } catch (err) {
        // Native `Function.prototype.toString.call(null)` has `at toString (<anonymous>)`
        // as line 1 and caller as line 2. Remove our wrapper frame (line 2).
        try {
          if (err && typeof err.stack === 'string') {
            const lines = err.stack.split('\n');
            if (lines.length > 3) {
              lines.splice(2, 1);
              err.stack = lines.join('\n');
            }
          }
        } catch {
          /* ignore */
        }
        throw err;
      }
    },
  };
  const nativeToString = toStringHolder.toString;
  fakeSource.set(nativeToString, 'function toString() { [native code] }');
  Object.defineProperty(Function.prototype, 'toString', {
    value: nativeToString,
    writable: true,
    enumerable: false,
    configurable: true,
  });

  const patchedNames = [];

  function mask(fn, source, label) {
    fakeSource.set(fn, source);
    if (label) patchedNames.push(label);
    return fn;
  }

  /*
   * Wrappers use method/accessor shorthand so they have no `.prototype` and
   * throw on `new`, matching native DOM getters/methods. Brand checks run
   * through the real native getter/method with stack cleanup on error.
   */
  function replaceGetter(owner, name, compute, label) {
    if (!owner) return false;
    let desc;
    try {
      desc = Object.getOwnPropertyDescriptor(owner, name);
    } catch {
      return false;
    }
    if (!desc || typeof desc.get !== 'function') return false;
    const nativeGet = desc.get;
    const holder = {
      get [name]() {
        try {
          Reflect.apply(nativeGet, this, []);
        } catch (err) {
          throw stripOwnFrame(err, 1);
        }
        return compute(this);
      },
    };
    const getter = Object.getOwnPropertyDescriptor(holder, name).get;
    try {
      Object.defineProperty(getter, 'name', { value: 'get ' + name, configurable: true });
      Object.defineProperty(owner, name, {
        get: getter,
        set: desc.set,
        enumerable: desc.enumerable,
        configurable: true,
      });
    } catch {
      return false;
    }
    mask(getter, 'function get ' + name + '() { [native code] }', label || name);
    return true;
  }

  function replaceMethod(owner, name, impl, label) {
    if (!owner) return false;
    let desc;
    try {
      desc = Object.getOwnPropertyDescriptor(owner, name);
    } catch {
      return false;
    }
    if (!desc || typeof desc.value !== 'function') return false;
    const holder = {
      [name]() {
        try {
          return Reflect.apply(impl, this, arguments);
        } catch (err) {
          throw stripOwnFrame(err, 2);
        }
      },
    };
    const wrapper = holder[name];
    try {
      Object.defineProperty(wrapper, 'length', { value: desc.value.length, configurable: true });
      Object.defineProperty(owner, name, {
        value: wrapper,
        writable: desc.writable,
        enumerable: desc.enumerable,
        configurable: true,
      });
    } catch {
      return false;
    }
    mask(wrapper, 'function ' + name + '() { [native code] }', label || name);
    return true;
  }

  const sameArray = (a, b) =>
    Array.isArray(a) && a.length === b.length && a.every((v, i) => v === b[i]);

  /* ------------------------------------------------------------------ *
   * navigator
   * ------------------------------------------------------------------ */

  const NAV =
    typeof Navigator !== 'undefined' && Navigator.prototype
      ? Navigator.prototype
      : typeof WorkerNavigator !== 'undefined' && WorkerNavigator.prototype
        ? WorkerNavigator.prototype
        : null;
  const UA = CFG.ua;

  try {
    if (navigator.userAgent !== UA.ua) replaceGetter(NAV, 'userAgent', () => UA.ua);
    if (navigator.appVersion !== UA.appVersion) replaceGetter(NAV, 'appVersion', () => UA.appVersion);
    if (navigator.platform !== UA.platform) replaceGetter(NAV, 'platform', () => UA.platform);

    const langs = Object.freeze(CFG.languages.slice());
    if (!sameArray(navigator.languages, langs) || navigator.languages !== navigator.languages) {
      replaceGetter(NAV, 'languages', () => langs);
    }

    if (navigator.hardwareConcurrency !== CFG.hardware.cores) {
      const cores = CFG.hardware.cores;
      replaceGetter(NAV, 'hardwareConcurrency', () => cores);
    }
    if ('deviceMemory' in navigator && navigator.deviceMemory !== CFG.hardware.memory) {
      const mem = CFG.hardware.memory;
      replaceGetter(NAV, 'deviceMemory', () => mem);
    }
    if (navigator.webdriver !== false) replaceGetter(NAV, 'webdriver', () => false);
    if (navigator.maxTouchPoints !== 0) replaceGetter(NAV, 'maxTouchPoints', () => 0);
  } catch {
    /* ignore */
  }

  // User-Agent Client Hints — only patch in JS when CDP userAgentMetadata is
  // not already in effect (e.g. inside detached workers).
  try {
    const UAD = W.NavigatorUAData;
    const uad = navigator.userAgentData;
    if (UAD && uad && UA.mode === 'custom') {
      const proto = UAD.prototype;
      const brands = Object.freeze(UA.brands.map((b) => ({ brand: b.brand, version: String(b.version) })));
      const fullVersionList = Object.freeze(
        (UA.fullVersionList || UA.brands).map((b) => ({ brand: b.brand, version: String(b.version) }))
      );

      const brandsDiffer = JSON.stringify(uad.brands) !== JSON.stringify(brands);
      if (brandsDiffer) {
        replaceGetter(proto, 'brands', () => brands);
      }
      if (uad.mobile !== UA.mobile) replaceGetter(proto, 'mobile', () => UA.mobile);
      if (uad.platform !== UA.platformName) replaceGetter(proto, 'platform', () => UA.platformName);

      // Only wrap getHighEntropyValues if CDP userAgentMetadata didn't already
      // populate brands natively.
      const origHighEntropy = proto.getHighEntropyValues;
      if (brandsDiffer && typeof origHighEntropy === 'function') {
        const extras = {
          platform: UA.platformName,
          platformVersion: UA.platformVersion,
          architecture: UA.architecture,
          bitness: UA.bitness,
          model: UA.model,
          uaFullVersion: UA.fullVersion,
          fullVersionList,
          wow64: false,
        };
        const impl = function getHighEntropyValues(hints) {
          return origHighEntropy.call(this, hints).then((base) => {
            const out = Object.assign({}, base, { brands, mobile: UA.mobile, platform: UA.platformName });
            if (Array.isArray(hints)) {
              for (const hint of hints) {
                if (Object.prototype.hasOwnProperty.call(extras, hint)) out[hint] = extras[hint];
              }
            }
            return out;
          });
        };
        replaceMethod(proto, 'getHighEntropyValues', impl, 'getHighEntropyValues');
      }
    }
  } catch {
    /* ignore */
  }

  /* ------------------------------------------------------------------ *
   * Proprietary media codecs (H.264 / AAC) parity for Chromium kernels
   *
   * Open-source Chromium snapshot kernels (150-156) are compiled without
   * proprietary H.264 (avc1) & AAC (mp4a) codecs, whereas Google Chrome
   * always reports "probably" / true. WAFs like Qrator (`cpt` payload key)
   * cross-check `Google Chrome` in Sec-CH-UA against `canPlayType` and
   * `MediaSource.isTypeSupported`, returning 403 when H.264/AAC are empty.
   * ------------------------------------------------------------------ */

  try {
    const HME = W.HTMLMediaElement && HTMLMediaElement.prototype;
    if (HME && typeof HME.canPlayType === 'function') {
      const testVid = HAS_DOCUMENT ? document.createElement('video') : null;
      const lacksH264 = testVid && HME.canPlayType.call(testVid, 'video/mp4; codecs="avc1.42E01E"') === '';
      if (lacksH264) {
        const origCanPlay = HME.canPlayType;
        const classifyProprietary = (mime) => {
          const s = String(mime ?? '').trim().toLowerCase();
          if (!s) return null;
          const hasCodecs = /;\s*codecs\s*=/.test(s);
          if (/^(?:video|audio)\/(?:mp4|x-m4v|x-m4a|m4a)\b/.test(s)) {
            if (!hasCodecs) return 'maybe';
            if (/\b(?:avc1|avc3|mp4a)\b/.test(s)) return 'probably';
          }
          if (/^audio\/(?:aac|aacp|3gpp|3gpp2)\b/.test(s)) {
            return 'probably';
          }
          return null;
        };

        replaceMethod(
          HME,
          'canPlayType',
          function canPlayType(type) {
            const nativeAns = origCanPlay.apply(this, arguments);
            if (nativeAns) return nativeAns;
            return classifyProprietary(type) ?? nativeAns;
          },
          'canPlayType'
        );

        const MS = W.MediaSource;
        if (MS && typeof MS.isTypeSupported === 'function') {
          const origIsSupported = MS.isTypeSupported;
          replaceMethod(
            MS,
            'isTypeSupported',
            function isTypeSupported(type) {
              const nativeAns = origIsSupported.apply(this, arguments);
              if (nativeAns) return true;
              const s = String(type ?? '').trim().toLowerCase();
              if (/^(?:video|audio)\/mp4\s*;\s*codecs\s*=.*\b(?:avc1|avc3|mp4a)\b/.test(s)) return true;
              if (/^audio\/aac\b/.test(s)) return true;
              return false;
            },
            'isTypeSupported'
          );
        }

        const MC = W.MediaCapabilities && MediaCapabilities.prototype;
        if (MC && typeof MC.decodingInfo === 'function') {
          const origDecoding = MC.decodingInfo;
          replaceMethod(
            MC,
            'decodingInfo',
            function decodingInfo(config) {
              return origDecoding.apply(this, arguments).then((res) => {
                try {
                  const vCt = String(config?.video?.contentType || '').toLowerCase();
                  const aCt = String(config?.audio?.contentType || '').toLowerCase();
                  if (
                    res &&
                    !res.supported &&
                    (/\b(?:avc1|avc3|mp4a)\b/.test(vCt) || /\b(?:mp4a|aac)\b/.test(aCt))
                  ) {
                    return Object.assign({}, res, { supported: true, smooth: true, powerEfficient: true });
                  }
                } catch {
                  /* ignore */
                }
                return res;
              });
            },
            'decodingInfo'
          );
        }
      }
    }
  } catch {
    /* ignore */
  }

  /* ------------------------------------------------------------------ *
   * screen
   * ------------------------------------------------------------------ */

  try {
    if (typeof Screen !== 'undefined') {
      const S = CFG.screen;
      const SP = Screen.prototype;
      const values = [
        ['width', S.width],
        ['height', S.height],
        ['availWidth', S.availWidth],
        ['availHeight', S.availHeight],
        ['colorDepth', S.colorDepth],
        ['pixelDepth', S.pixelDepth],
      ];
      for (const [key, value] of values) {
        if (screen[key] !== value) {
          const v = value;
          replaceGetter(SP, key, () => v);
        }
      }
      if ('availLeft' in screen && screen.availLeft !== S.availLeft) {
        replaceGetter(SP, 'availLeft', () => S.availLeft);
      }
      if ('availTop' in screen && screen.availTop !== S.availTop) {
        replaceGetter(SP, 'availTop', () => S.availTop);
      }
    }
  } catch {
    /* ignore */
  }

  /* ------------------------------------------------------------------ *
   * WebRTC (prevents UDP STUN leak through system TUN VPN, optionally
   * spoofs ICE candidates & SDP to match the proxy's public IP)
   * ------------------------------------------------------------------ */

  try {
    const webrtcMode = CFG.webrtc || 'spoof';
    const spoofIp = CFG.webrtcIp || null;
    const NativePC = W.RTCPeerConnection || W.webkitRTCPeerConnection;

    if (NativePC && (webrtcMode === 'off' || webrtcMode === 'disable_udp' || spoofIp)) {
      const ipv4Re = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g;
      const fakePort = 49152 + ((CFG.canvas?.seed ?? 1337) % 14000);

      const rewriteIp = (str) => {
        if (!str || typeof str !== 'string') return str;
        if (!spoofIp || webrtcMode === 'off' || webrtcMode === 'disable_udp') {
          return str.replace(ipv4Re, '0.0.0.0');
        }
        return str.replace(ipv4Re, (ip) => (ip === '0.0.0.0' || ip === '127.0.0.1' ? ip : spoofIp));
      };

      const injectSdpCandidate = (sdp) => {
        if (!sdp || typeof sdp !== 'string') return sdp;
        let out = rewriteIp(sdp);
        if (spoofIp && (webrtcMode === 'spoof' || webrtcMode === 'proxy')) {
          out = out.replace(/c=IN IP4 [^\r\n]+/g, `c=IN IP4 ${spoofIp}`);
          if (!out.includes(` ${spoofIp} `)) {
            const ufragMatch = /a=ice-ufrag:([^\r\n]+)/.exec(out);
            const ufrag = ufragMatch ? ufragMatch[1] : 'ad01';
            const candLine = `a=candidate:2999745851 1 udp 1686052607 ${spoofIp} ${fakePort} typ srflx raddr 0.0.0.0 rport 0 generation 0 ufrag ${ufrag} network-cost 999\r\n`;
            out = out.endsWith('\r\n') ? out + candLine : out + '\r\n' + candLine;
          }
        }
        return out;
      };

      const wrapDesc = (desc) => {
        if (!desc) return desc;
        try {
          return new RTCSessionDescription({ type: desc.type, sdp: injectSdpCandidate(desc.sdp) });
        } catch {
          return { type: desc.type, sdp: injectSdpCandidate(desc.sdp) };
        }
      };

      const WrappedPC = function RTCPeerConnection(config, constraints) {
        // Strip external STUN/TURN servers so Chrome never sends direct UDP
        // packets into a TUN VPN (e.g. NekoBox) leaking the VPN exit IP.
        let safeConfig = config;
        if (config && typeof config === 'object') {
          safeConfig = Object.assign({}, config, { iceServers: [] });
        }
        const pc = constraints !== undefined ? new NativePC(safeConfig, constraints) : new NativePC(safeConfig);

        // Emit a clean synthetic srflx candidate carrying the proxy's public IP
        // right after setLocalDescription completes.
        if (spoofIp && (webrtcMode === 'spoof' || webrtcMode === 'proxy')) {
          const origSetLocal = pc.setLocalDescription.bind(pc);
          let emitted = false;
          Object.defineProperty(pc, 'setLocalDescription', {
            value: function setLocalDescription(desc) {
              const p = origSetLocal(desc);
              if (!emitted) {
                emitted = true;
                p.then(() => {
                  setTimeout(() => {
                    try {
                      const sdpText = pc.localDescription?.sdp || '';
                      const ufragMatch = /a=ice-ufrag:([^\r\n]+)/.exec(sdpText);
                      const ufrag = ufragMatch ? ufragMatch[1] : 'ad01';
                      const candStr = `candidate:2999745851 1 udp 1686052607 ${spoofIp} ${fakePort} typ srflx raddr 0.0.0.0 rport 0 generation 0 ufrag ${ufrag} network-cost 999`;
                      const iceCand = new RTCIceCandidate({ candidate: candStr, sdpMid: '0', sdpMLineIndex: 0 });
                      const evt = new RTCPeerConnectionIceEvent('icecandidate', { candidate: iceCand });
                      pc.dispatchEvent(evt);
                    } catch {
                      /* ignore */
                    }
                  }, 15);
                }).catch(() => {});
              }
              return p;
            },
            configurable: true,
            writable: true,
          });
        }
        return pc;
      };

      WrappedPC.prototype = NativePC.prototype;
      Object.setPrototypeOf(WrappedPC, NativePC);
      mask(WrappedPC, 'function RTCPeerConnection() { [native code] }', 'RTCPeerConnection');

      // Sanitize SDP getters on prototype so reading localDescription never leaks
      for (const prop of ['localDescription', 'currentLocalDescription', 'pendingLocalDescription']) {
        const origDesc = Object.getOwnPropertyDescriptor(NativePC.prototype, prop);
        if (origDesc && typeof origDesc.get === 'function') {
          const origGet = origDesc.get;
          replaceGetter(NativePC.prototype, prop, (self) => wrapDesc(origGet.call(self)), prop);
        }
      }

      if (W.RTCPeerConnection) W.RTCPeerConnection = WrappedPC;
      if (W.webkitRTCPeerConnection) W.webkitRTCPeerConnection = WrappedPC;
    }
  } catch {
    /* ignore */
  }

  /* ------------------------------------------------------------------ *
   * Canvas & WebGL
   *
   * Coordinate-keyed, idempotent edge-only LSB perturbation:
   *   - Never touches transparent (alpha === 0) or flat solid background pixels
   *   - Only perturbs antialiased edge pixels (where alpha < 255 or neighbor
   *     color differs), mimicking real GPU subpixel/driver rounding
   *   - Sets the LSB deterministically from (globalX, globalY, seed), so:
   *       * toDataURL() -> Image -> drawImage() -> getImageData() is IDENTICAL
   *       * getImageData(sx, sy, sw, sh) matches the exact sub-rect of full read
   *       * Different profiles (different seeds) produce unique hashes
   * ------------------------------------------------------------------ */

  const C2D = W.CanvasRenderingContext2D;
  const OCR2D = W.OffscreenCanvasRenderingContext2D;
  const nativeGetImageData = C2D ? C2D.prototype.getImageData : null;
  const nativeOffscreenGetImageData = OCR2D ? OCR2D.prototype.getImageData : null;

  const canvasSeed = (CFG.canvas && CFG.canvas.seed) >>> 0;
  const canvasNoise = (CFG.canvas && CFG.canvas.noise) ?? 0.5;

  function mix32(x, y, seed) {
    let h = (Math.imul(x | 0, 0x9e3779b1) ^ Math.imul(y | 0, 0x85ebca77) ^ seed) >>> 0;
    h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0;
    h = Math.imul(h ^ (h >>> 12), 0x297a2d39) >>> 0;
    return (h ^ (h >>> 15)) >>> 0;
  }

  function perturbPixels(img, seed, strength, offsetX = 0, offsetY = 0) {
    if (strength <= 0) return;
    const data = img.data;
    const w = img.width;
    const h = img.height;
    if (!w || !h || !data) return;

    // Probability threshold out of 256 (higher strength = more edge pixels touched)
    const threshold = Math.max(4, Math.min(96, Math.round(strength * 48)));

    for (let y = 0; y < h; y++) {
      const rowOff = y * w * 4;
      const gy = offsetY + y;
      for (let x = 0; x < w; x++) {
        const i = rowOff + x * 4;
        const a = data[i + 3];
        if (a === 0) continue; // Never touch transparent background

        // Only perturb antialiased / edge pixels (semi-transparent or gradient)
        let isEdge = a < 255;
        if (!isEdge && x > 0) {
          const prev = i - 4;
          if (
            Math.abs(data[i] - data[prev]) > 2 ||
            Math.abs(data[i + 1] - data[prev + 1]) > 2 ||
            Math.abs(data[i + 2] - data[prev + 2]) > 2
          ) {
            isEdge = true;
          }
        }
        if (!isEdge) continue;

        const gx = offsetX + x;
        const hash = mix32(gx, gy, seed);
        if ((hash & 0xff) >= threshold) continue;

        // Idempotent LSB assignment on one RGB channel: applying twice gives
        // the exact same byte, so toDataURL -> drawImage -> getImageData matches.
        const ch = (hash >>> 8) % 3;
        const idx = i + ch;
        const v = data[idx];
        if (v > 1 && v < 254) {
          data[idx] = (v & 0xfe) | ((hash >>> 10) & 1);
        }
      }
    }
  }

  function noiseImageData(img, sx = 0, sy = 0) {
    try {
      perturbPixels(img, canvasSeed, canvasNoise, Math.floor(Number(sx) || 0), Math.floor(Number(sy) || 0));
    } catch {
      /* ignore */
    }
    return img;
  }

  // WebGL
  try {
    const GL = CFG.webgl;
    if (GL) {
      const patchContext = (proto) => {
        if (!proto) return;
        const orig = proto.getParameter;
        if (typeof orig === 'function') {
          const impl = function getParameter(pname) {
            const real = orig.apply(this, arguments);
            switch (pname) {
              case 0x9245:
                return real === null ? real : GL.unmaskedVendor;
              case 0x9246:
                return real === null ? real : GL.unmaskedRenderer;
              case 0x1f00:
                return GL.vendor;
              case 0x1f01:
                return GL.renderer;
              default:
                return real;
            }
          };
          replaceMethod(proto, 'getParameter', impl, 'getParameter');
        }

        const origRead = proto.readPixels;
        if (typeof origRead === 'function') {
          const readImpl = function readPixels(x, y, w, h, format, type, pixels) {
            const out = origRead.apply(this, arguments);
            try {
              if (pixels instanceof Uint8Array && pixels.length >= 4 && w > 0 && h > 0) {
                perturbPixels({ data: pixels, width: w, height: h }, (canvasSeed ^ 0x5bd1e995) >>> 0, canvasNoise, x, y);
              }
            } catch {
              /* ignore */
            }
            return out;
          };
          replaceMethod(proto, 'readPixels', readImpl, 'readPixels');
        }
      };
      patchContext(W.WebGLRenderingContext && WebGLRenderingContext.prototype);
      patchContext(W.WebGL2RenderingContext && WebGL2RenderingContext.prototype);
    }
  } catch {
    /* ignore */
  }

  // 2D & Offscreen Canvas
  try {
    const HTMLCanvas = W.HTMLCanvasElement && HTMLCanvasElement.prototype;

    if (HTMLCanvas && nativeGetImageData && HAS_DOCUMENT && canvasNoise > 0) {
      const scratch = (source) => {
        const w = source.width;
        const h = source.height;
        if (!w || !h) return null;
        const copy = document.createElement('canvas');
        copy.width = w;
        copy.height = h;
        const ctx = copy.getContext('2d');
        if (!ctx) return null;
        ctx.drawImage(source, 0, 0);
        const img = nativeGetImageData.call(ctx, 0, 0, w, h);
        perturbPixels(img, canvasSeed, canvasNoise, 0, 0);
        ctx.putImageData(img, 0, 0);
        return copy;
      };

      const origToDataURL = HTMLCanvas.toDataURL;
      if (typeof origToDataURL === 'function') {
        const impl = function toDataURL() {
          // Brand check on `this` first so `.call({})` throws natively
          if (!(this instanceof HTMLCanvasElement)) return origToDataURL.apply(this, arguments);
          try {
            const copy = scratch(this);
            if (copy) return origToDataURL.apply(copy, arguments);
          } catch {
            /* tainted canvas or zero-size */
          }
          return origToDataURL.apply(this, arguments);
        };
        replaceMethod(HTMLCanvas, 'toDataURL', impl, 'toDataURL');
      }

      const origToBlob = HTMLCanvas.toBlob;
      if (typeof origToBlob === 'function') {
        const impl = function toBlob(callback, type, quality) {
          if (!(this instanceof HTMLCanvasElement)) return origToBlob.apply(this, arguments);
          try {
            const copy = scratch(this);
            if (copy) return origToBlob.call(copy, callback, type, quality);
          } catch {
            /* ignore */
          }
          return origToBlob.call(this, callback, type, quality);
        };
        replaceMethod(HTMLCanvas, 'toBlob', impl, 'toBlob');
      }
    }

    if (C2D && nativeGetImageData && canvasNoise > 0) {
      const impl = function getImageData(sx, sy, sw, sh) {
        return noiseImageData(nativeGetImageData.call(this, sx, sy, sw, sh), sx, sy);
      };
      replaceMethod(C2D.prototype, 'getImageData', impl, 'getImageData');
    }

    if (OCR2D && nativeOffscreenGetImageData && canvasNoise > 0) {
      const impl = function getImageData(sx, sy, sw, sh) {
        return noiseImageData(nativeOffscreenGetImageData.call(this, sx, sy, sw, sh), sx, sy);
      };
      replaceMethod(OCR2D.prototype, 'getImageData', impl, 'getImageData');
    }

    const Offscreen = W.OffscreenCanvas;
    if (Offscreen && OCR2D && nativeOffscreenGetImageData && typeof Offscreen.prototype.convertToBlob === 'function' && canvasNoise > 0) {
      const origConvert = Offscreen.prototype.convertToBlob;
      const impl = function convertToBlob() {
        try {
          const w = this.width;
          const h = this.height;
          if (w && h) {
            const copy = new Offscreen(w, h);
            const ctx = copy.getContext('2d');
            if (ctx) {
              ctx.drawImage(this, 0, 0);
              const img = nativeOffscreenGetImageData.call(ctx, 0, 0, w, h);
              noiseImageData(img, 0, 0);
              ctx.putImageData(img, 0, 0);
              return origConvert.call(copy, arguments[0]);
            }
          }
        } catch {
          /* ignore */
        }
        return origConvert.call(this, arguments[0]);
      };
      replaceMethod(Offscreen.prototype, 'convertToBlob', impl, 'convertToBlob');
    }
  } catch {
    /* ignore */
  }

  /* ------------------------------------------------------------------ *
   * Audio (consistent across both getChannelData AND copyFromChannel,
   * never perturbs exact-zero silence samples)
   * ------------------------------------------------------------------ */

  try {
    const AB = W.AudioBuffer;
    const OAC = W.OfflineAudioContext || W.webkitOfflineAudioContext;
    const audioStrength = CFG.audio?.noise ?? 0.35;
    if (AB && CFG.audio && CFG.audio.seed !== undefined && audioStrength > 0) {
      const origGetChannelData = AB.prototype.getChannelData;
      const origCopyFromChannel = AB.prototype.copyFromChannel;
      const renderedBuffers = new WeakSet();
      const done = new WeakMap();
      const audioSeed = CFG.audio.seed >>> 0;
      const amp = 1e-7 * (0.35 + audioStrength) * 2;

      if (OAC && typeof OAC.prototype.startRendering === 'function') {
        const origStartRendering = OAC.prototype.startRendering;
        replaceMethod(
          OAC.prototype,
          'startRendering',
          function startRendering() {
            const p = origStartRendering.apply(this, arguments);
            if (p && typeof p.then === 'function') {
              return p.then((buf) => {
                if (buf && typeof buf === 'object') renderedBuffers.add(buf);
                return buf;
              });
            }
            return p;
          },
          'startRendering'
        );
      }

      const perturbChannel = (buf, channel) => {
        const arr = origGetChannelData.call(buf, channel);
        try {
          if (!renderedBuffers.has(buf)) return arr;
          let seen = done.get(buf);
          if (!seen) {
            seen = new Set();
            done.set(buf, seen);
          }
          if (arr && arr.length && !seen.has(channel)) {
            seen.add(channel);
            // Sample-index-keyed deterministic perturbation, only on non-zero samples
            for (let i = 0; i < arr.length; i++) {
              const v = arr[i];
              if (v === 0) continue;
              const h = mix32(i, channel, audioSeed);
              arr[i] = v + (((h >>> 0) / 4294967296) - 0.5) * amp;
            }
          }
        } catch {
          /* ignore */
        }
        return arr;
      };

      replaceMethod(
        AB.prototype,
        'getChannelData',
        function getChannelData(channel) {
          return perturbChannel(this, channel);
        },
        'getChannelData'
      );

      if (typeof origCopyFromChannel === 'function') {
        replaceMethod(
          AB.prototype,
          'copyFromChannel',
          function copyFromChannel(destination, channelNumber, startInChannel) {
            perturbChannel(this, channelNumber);
            return origCopyFromChannel.apply(this, arguments);
          },
          'copyFromChannel'
        );
      }
    }

    const AN = W.AnalyserNode;
    if (AN && CFG.audio && audioStrength > 0) {
      const origFloat = AN.prototype.getFloatFrequencyData;
      if (typeof origFloat === 'function') {
        const audioSeed = CFG.audio.seed >>> 0;
        const impl = function getFloatFrequencyData(array) {
          const out = origFloat.call(this, array);
          try {
            if (array && array.length) {
              for (let i = 0; i < array.length; i++) {
                if (array[i] === 0 || !Number.isFinite(array[i])) continue;
                const h = mix32(i, 77, audioSeed);
                array[i] += (((h >>> 0) / 4294967296) - 0.5) * 1e-7;
              }
            }
          } catch {
            /* ignore */
          }
          return out;
        };
        replaceMethod(AN.prototype, 'getFloatFrequencyData', impl, 'getFloatFrequencyData');
      }
    }
  } catch {
    /* ignore */
  }

  /* ------------------------------------------------------------------ *
   * Timezone / locale fallback (for detached workers)
   * ------------------------------------------------------------------ */

  try {
    const DTF = W.Intl && Intl.DateTimeFormat;
    if (DTF) {
      const ref = new DTF().resolvedOptions();
      const tzWrong = CFG.timezone && ref.timeZone !== CFG.timezone;
      const localeWrong = CFG.locale && String(ref.locale || '').toLowerCase() !== CFG.locale.toLowerCase();
      if (tzWrong || localeWrong) {
        const orig = DTF.prototype.resolvedOptions;
        const impl = function resolvedOptions() {
          const out = orig.call(this);
          if (out && typeof out === 'object') {
            if (tzWrong) out.timeZone = CFG.timezone;
            if (localeWrong) out.locale = CFG.locale;
          }
          return out;
        };
        replaceMethod(DTF.prototype, 'resolvedOptions', impl, 'resolvedOptions');
      }

      if (tzWrong) {
        const parts = (date, tz) => {
          const dtf = new DTF('en-US', {
            timeZone: tz,
            hour12: false,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
          });
          const out = {};
          for (const p of dtf.formatToParts(date)) out[p.type] = p.value;
          return out;
        };
        const offsetFor = (date) => {
          try {
            const p = parts(date, CFG.timezone);
            const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
            return Math.round((date.getTime() - asUTC) / 60000);
          } catch {
            return date.getTimezoneOffset();
          }
        };
        const implOffset = function getTimezoneOffset() {
          const off = offsetFor(this);
          return off === 0 ? 0 : off;
        };
        if (new Date().getTimezoneOffset() !== offsetFor(new Date())) {
          replaceMethod(Date.prototype, 'getTimezoneOffset', implOffset, 'getTimezoneOffset');
        }
      }
    }
  } catch {
    /* ignore */
  }

  /* ------------------------------------------------------------------ *
   * Optional surfaces
   * ------------------------------------------------------------------ */

  try {
    if (CFG.connection && W.NetworkInformation) {
      const P = NetworkInformation.prototype;
      const c = navigator.connection || {};
      if (c.effectiveType !== CFG.connection.effectiveType) {
        const v = CFG.connection.effectiveType;
        replaceGetter(P, 'effectiveType', () => v);
      }
      if (typeof c.rtt === 'number' && c.rtt !== CFG.connection.rtt) {
        const v = CFG.connection.rtt;
        replaceGetter(P, 'rtt', () => v);
      }
      if (typeof c.downlink === 'number' && c.downlink !== CFG.connection.downlink) {
        const v = CFG.connection.downlink;
        replaceGetter(P, 'downlink', () => v);
      }
    }
  } catch {
    /* ignore */
  }

  if (CFG.debug) {
    try {
      Object.defineProperty(W, '__adPatched', {
        value: patchedNames,
        enumerable: false,
        configurable: true,
      });
    } catch {
      /* ignore */
    }
  }
})();
