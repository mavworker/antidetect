/* eslint-disable no-undef */
// Runs inside the tested browser page. Everything here is what a real
// fingerprinting script would look at.
(() => {
  const out = { checks: [], raw: {} };

  const add = (name, ok, actual, expected) => {
    out.checks.push({ name, ok: Boolean(ok), actual, expected });
  };

  const hashStr = (s) => {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  };

  const nativeLike = (fn) =>
    typeof fn === 'function' && /\{\s*\[native code\]\s*\}/.test(Function.prototype.toString.call(fn));

  const descGetter = (obj, name) => {
    try {
      const d = Object.getOwnPropertyDescriptor(obj, name);
      return d && d.get;
    } catch {
      return null;
    }
  };

  function drawScene(ctx) {
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#f2f2f2';
    ctx.fillRect(0, 0, 220, 40);
    ctx.fillStyle = '#1a3d6d';
    ctx.font = '15px "Segoe UI", Arial, sans-serif';
    ctx.fillText('AntiDetect \u03c0\u0416 42', 6, 24);
    ctx.fillStyle = 'rgba(210, 40, 90, 0.65)';
    ctx.beginPath();
    ctx.arc(185, 20, 13, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#0a8f3c';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(0, 34);
    ctx.lineTo(220, 9);
    ctx.stroke();
  }

  function canvasHash() {
    const c = document.createElement('canvas');
    c.width = 220;
    c.height = 40;
    const ctx = c.getContext('2d');
    drawScene(ctx);
    return hashStr(c.toDataURL('image/png'));
  }

  function canvasPixelsHash() {
    const c = document.createElement('canvas');
    c.width = 220;
    c.height = 40;
    const ctx = c.getContext('2d');
    drawScene(ctx);
    const data = ctx.getImageData(0, 0, 220, 40).data;
    let h = 0x811c9dc5;
    for (let i = 0; i < data.length; i += 7) {
      h ^= data[i];
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  function glInfo() {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl') || c.getContext('experimental-webgl');
    if (!gl) return null;
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    return {
      vendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
      renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
    };
  }

  function gl2Info() {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2');
    if (!gl) return null;
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    return {
      vendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
      renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
    };
  }

  async function audioHash() {
    try {
      const ctx = new OfflineAudioContext(1, 44100, 44100);
      const osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(10000, 0);
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -50;
      comp.knee.value = 40;
      comp.ratio.value = 12;
      comp.attack.value = 0;
      comp.release.value = 0.25;
      osc.connect(comp);
      comp.connect(ctx.destination);
      osc.start(0);
      const buffer = await ctx.startRendering();
      const channel = buffer.getChannelData(0);
      let sum = 0;
      for (let i = 0; i < channel.length; i++) sum += Math.abs(channel[i]);
      return sum.toString(36);
    } catch (err) {
      return 'error:' + err.message;
    }
  }

  async function uaData() {
    if (!navigator.userAgentData) return null;
    try {
      const he = await navigator.userAgentData.getHighEntropyValues([
        'platformVersion',
        'architecture',
        'bitness',
        'fullVersionList',
        'uaFullVersion',
      ]);
      return {
        brands: navigator.userAgentData.brands,
        platform: navigator.userAgentData.platform,
        mobile: navigator.userAgentData.mobile,
        platformVersion: he.platformVersion,
        architecture: he.architecture,
        bitness: he.bitness,
        uaFullVersion: he.uaFullVersion,
        fullVersionList: he.fullVersionList,
      };
    } catch (err) {
      return { error: String(err) };
    }
  }

  // Same-origin iframe: a different realm, same process. Most injected
  // fingerprints leak here because the patch only ran in the top document.
  function frameReport() {
    return new Promise((resolve) => {
      const iframe = document.createElement('iframe');
      iframe.style.cssText = 'position:absolute;left:-9999px;width:200px;height:100px';
      iframe.srcdoc = '<!doctype html><html><body><p>x</p></body></html>';
      iframe.onload = () => {
        try {
          const w = iframe.contentWindow;
          const code =
            '(' +
            function () {
              const hash = (s) => {
                let h = 0x811c9dc5;
                for (let i = 0; i < s.length; i++) {
                  h ^= s.charCodeAt(i);
                  h = Math.imul(h, 0x01000193) >>> 0;
                }
                return (h >>> 0).toString(16).padStart(8, '0');
              };
              const c = document.createElement('canvas');
              c.width = 220;
              c.height = 40;
              const ctx = c.getContext('2d');
              ctx.textBaseline = 'alphabetic';
              ctx.fillStyle = '#f2f2f2';
              ctx.fillRect(0, 0, 220, 40);
              ctx.fillStyle = '#1a3d6d';
              ctx.font = '15px "Segoe UI", Arial, sans-serif';
              ctx.fillText('AntiDetect \u03c0\u0416 42', 6, 24);
              ctx.fillStyle = 'rgba(210, 40, 90, 0.65)';
              ctx.beginPath();
              ctx.arc(185, 20, 13, 0, Math.PI * 2);
              ctx.fill();
              ctx.strokeStyle = '#0a8f3c';
              ctx.lineWidth = 1.5;
              ctx.beginPath();
              ctx.moveTo(0, 34);
              ctx.lineTo(220, 9);
              ctx.stroke();
              const gl = document.createElement('canvas').getContext('webgl');
              let renderer = null;
              if (gl) {
                const dbg = gl.getExtension('WEBGL_debug_renderer_info');
                renderer = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
              }
              return {
                canvas: hash(c.toDataURL('image/png')),
                ua: navigator.userAgent,
                platform: navigator.platform,
                languages: Array.from(navigator.languages || []).join(','),
                timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                screenWidth: screen.width,
                webdriver: navigator.webdriver,
                renderer,
              };
            }.toString() +
            ')()';
          resolve(w.eval(code));
        } catch (err) {
          resolve({ error: String(err) });
        } finally {
          iframe.remove();
        }
      };
      document.body.appendChild(iframe);
    });
  }

  (async () => {
    try {
      out.raw = {
        userAgent: navigator.userAgent,
        appVersion: navigator.appVersion,
        platform: navigator.platform,
        languages: Array.from(navigator.languages || []),
        language: navigator.language,
        hardwareConcurrency: navigator.hardwareConcurrency,
        deviceMemory: navigator.deviceMemory,
        webdriver: navigator.webdriver,
        maxTouchPoints: navigator.maxTouchPoints,
        screen: {
          width: screen.width,
          height: screen.height,
          availWidth: screen.availWidth,
          availHeight: screen.availHeight,
          colorDepth: screen.colorDepth,
          pixelDepth: screen.pixelDepth,
        },
        window: { innerWidth, innerHeight, outerWidth, outerHeight, devicePixelRatio },
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        locale: Intl.DateTimeFormat().resolvedOptions().locale,
        timezoneOffset: new Date().getTimezoneOffset(),
        plugins: navigator.plugins ? navigator.plugins.length : 0,
        canvas: canvasHash(),
        canvas2: canvasHash(),
        canvasPixels: canvasPixelsHash(),
        gl: glInfo(),
        gl2: gl2Info(),
        uaData: await uaData(),
        audio: await audioHash(),
        frame: await frameReport(),
        globals: {
          adPatched: typeof window.__adPatched !== 'undefined' ? window.__adPatched : null,
          adCfg: typeof window.__AD_CFG__ !== 'undefined',
          webdriverOwn: Object.prototype.hasOwnProperty.call(navigator, 'webdriver'),
        },
      };

      // native-look checks
      add('toString is native-looking', nativeLike(Function.prototype.toString), null, null);
      add('navigator.userAgent getter native', nativeLike(descGetter(Navigator.prototype, 'userAgent')), null, null);
      add('navigator.platform getter native', nativeLike(descGetter(Navigator.prototype, 'platform')), null, null);
      add('navigator.languages getter native', nativeLike(descGetter(Navigator.prototype, 'languages')), null, null);
      add('hardwareConcurrency getter native', nativeLike(descGetter(Navigator.prototype, 'hardwareConcurrency')), null, null);
      add('screen.width getter native', nativeLike(descGetter(Screen.prototype, 'width')), null, null);
      add('canvas.toDataURL native', nativeLike(HTMLCanvasElement.prototype.toDataURL), null, null);
      add('canvas.getImageData native', nativeLike(CanvasRenderingContext2D.prototype.getImageData), null, null);
      add('webgl.getParameter native', nativeLike(WebGLRenderingContext.prototype.getParameter), null, null);
      add('audio.getChannelData native', nativeLike(AudioBuffer.prototype.getChannelData), null, null);

      // consistency checks that do not need the expected profile
      add('canvas hash is stable within a session', out.raw.canvas === out.raw.canvas2, out.raw.canvas, out.raw.canvas2);
      add('navigator.languages is frozen', Object.isFrozen(navigator.languages), Object.isFrozen(navigator.languages), true);
      add('navigator.languages is cached', navigator.languages === navigator.languages, null, null);
      add('webdriver is false', navigator.webdriver === false, navigator.webdriver, false);
      add('no profile leaks into globals', out.raw.globals.adPatched === null, out.raw.globals.adPatched, null);
      add('no config object on window', out.raw.globals.adCfg === false, out.raw.globals.adCfg, false);
      add('webdriver is not an own property', out.raw.globals.webdriverOwn === false, out.raw.globals.webdriverOwn, false);
      add('plugins present', out.raw.plugins > 0, out.raw.plugins, '>0');
      add('window fits inside the claimed screen', outerWidth <= screen.availWidth && outerHeight <= screen.availHeight, `${outerWidth}x${outerHeight}`, `<=${screen.availWidth}x${screen.availHeight}`);
      add('iframe inherits the same canvas', !out.raw.frame.error && out.raw.frame.canvas === out.raw.canvas, out.raw.frame.canvas, out.raw.canvas);
      add('iframe inherits the same UA', out.raw.frame.ua === navigator.userAgent, out.raw.frame.ua, navigator.userAgent);
      add('iframe inherits the same platform', out.raw.frame.platform === navigator.platform, out.raw.frame.platform, navigator.platform);
      add('iframe inherits the same renderer', out.raw.frame.renderer === (out.raw.gl && out.raw.gl.renderer), out.raw.frame.renderer, out.raw.gl && out.raw.gl.renderer);
    } catch (err) {
      out.error = String(err && err.stack ? err.stack : err);
    }

    try {
      await fetch('/report', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: window.__SELFTEST_TOKEN, data: out }),
      });
    } catch (err) {
      // last resort: surface the failure through the page title
      document.title = 'report-failed: ' + err.message;
    }
  })();
})();
