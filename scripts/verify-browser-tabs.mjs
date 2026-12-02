// Run under Node: node scripts/verify-browser-tabs.mjs
// Drives the integrated browser in real Electron/Chromium against a loopback fixture:
//   Pass 1 (CPU / software): offscreen frames over a MessagePort, user input, agent snapshot/click/
//     type through CDP, navigation policy, sensitive-field refusal, take-over, window.open → tab,
//     ultrawide resize, DPR rescale, tab deloading (explicit + LRU) with full history restoration.
//   Pass 2 (GPU shared textures): hardware-accelerated OSR with `useSharedTexture: true`, Electron
//     `sharedTexture` → preload `installBrowserFramePortRelay` → `VideoFrame` → WebGL2 canvas.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { buildSync } from 'esbuild';

const require = createRequire(import.meta.url);
const directory = mkdtempSync(join(tmpdir(), 'valkade-browser-smoke-'));
const cpuEntry = join(directory, 'smoke-cpu.cjs');
const gpuEntry = join(directory, 'smoke-gpu.cjs');
const gpuPreload = join(directory, 'gpu-preload.cjs');
const gpuHtml = join(directory, 'gpu-viewer.html');
const root = resolve(import.meta.dirname, '..');

function runElectron(entryFile, marker, label) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  console.log(`Running real Electron integrated-browser smoke test (${label})`);
  const result = spawnSync(require('electron'), [entryFile], { cwd: root, env, encoding: 'utf8', timeout: 90_000 });
  process.stdout.write(result.stdout ?? '');
  process.stderr.write(result.stderr ?? '');
  if (result.error) throw result.error;
  if (result.status !== 0 || !result.stdout?.includes(marker)) {
    throw new Error(`Electron (${label}) exited with status ${result.status} without ${marker}.`);
  }
}

try {
  // ---- Pass 1: CPU fallback + full interaction + deloading & history restoration ----
  buildSync({
    stdin: {
      resolveDir: root,
      sourcefile: 'browser-smoke-cpu.ts',
      contents: `
        import { app, BrowserWindow, nativeImage } from 'electron';
        import { strict as assert } from 'node:assert';
        import { createServer } from 'node:http';
        import { randomUUID } from 'node:crypto';
        import { BrowserTabManager } from './src/main/browser/browser-tab-manager';
        import { BrowserAgentController } from './src/main/browser/agent/browser-agent-controller';
        import { NOOP_RECORDER_FACTORY } from './src/main/browser/recording/recorder';
        import { normalizeBrowserSettings } from './src/shared/browser/browser-settings';
        import { BROWSER_IPC } from './src/shared/browser/browser-ipc';

        const RED_SVG = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="rgb(255,0,0)"/></svg>').toString('base64');
        const MAGENTA_SVG = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="70"><rect width="100" height="70" fill="rgb(255,0,255)"/></svg>').toString('base64');
        const PAGE = '<!doctype html><html><head><title>Fixture</title></head><body style="margin:0;min-height:2400px;background:rgb(0,0,255)">' +
          '<button id="paint" style="position:absolute;left:10px;top:10px;width:120px;height:40px" onclick="document.body.style.background=\\'rgb(0,255,0)\\';document.title=\\'painted\\'">Paint</button>' +
          '<input id="q" aria-label="Query" style="position:absolute;left:10px;top:70px">' +
          '<input id="pw" type="password" aria-label="Password" style="position:absolute;left:10px;top:110px">' +
          '<button id="pop" style="position:absolute;left:10px;top:150px" onclick="window.open(\\'/two\\')">Popup</button>' +
          '<button id="dbl" style="position:absolute;left:160px;top:10px;width:100px;height:40px" ondblclick="window._dbl=true" oncontextmenu="event.preventDefault();window._rclick=true">Multi</button>' +
          '<button id="hov" style="position:absolute;left:160px;top:70px;width:100px;height:40px" onmouseenter="document.getElementById(\\'menu\\').style.display=\\'block\\'">Menu</button>' +
          '<div id="menu" style="display:none;position:absolute;left:160px;top:120px"><button id="mitem" onclick="setTimeout(()=>{const p=document.createElement(\\'p\\');p.textContent=\\'Async Ready\\';document.body.appendChild(p);},180)">Trigger Async</button></div>' +
          '<img id="hero" alt="Red Hero" src="' + RED_SVG + '" style="position:absolute;left:300px;top:20px;width:120px;height:80px;display:block">' +
          '<img id="gallery" alt="" src="' + MAGENTA_SVG + '" style="position:absolute;left:300px;top:950px;width:100px;height:70px;display:block">' +
          '<canvas id="chart" aria-label="Yellow Chart" width="90" height="60" style="position:absolute;left:450px;top:20px;width:90px;height:60px;display:block"></canvas>' +
          '<svg id="diagram" width="80" height="60" style="position:absolute;left:560px;top:20px;display:block"><rect width="80" height="60" fill="rgb(0,255,255)"/></svg>' +
          '<div id="player" class="html5-video-player ad-showing ytp-autohide" style="position:absolute;left:300px;top:140px;width:160px;height:90px" onmouseenter="this.classList.remove(\\'ytp-autohide\\');const bar=document.getElementById(\\'custom-controls\\');bar.style.opacity=\\'1\\';bar.style.pointerEvents=\\'auto\\'" onmouseleave="this.classList.add(\\'ytp-autohide\\');const bar=document.getElementById(\\'custom-controls\\');bar.style.opacity=\\'0\\';bar.style.pointerEvents=\\'none\\'">' +
            '<video id="clip" aria-label="Demo Clip" muted playsinline style="width:160px;height:90px;display:block;background:rgb(0,180,0)"></video>' +
            '<div id="custom-controls" class="ytp-chrome-bottom" style="position:absolute;left:0;right:0;top:44px;height:20px;opacity:0;pointer-events:none;display:flex;gap:2px;z-index:2">' +
              '<button id="ctrl-play" class="ytp-play-button" aria-label="Play (k)" style="width:24px;height:18px;font-size:9px">Play</button>' +
              '<button id="ctrl-settings" class="ytp-settings-button" aria-label="Settings" aria-expanded="false" style="width:28px;height:18px;font-size:9px" onclick="window._settingsOpened=true;this.setAttribute(\\'aria-expanded\\',\\'true\\')">Set</button>' +
              '<button id="ctrl-fs" class="ytp-fullscreen-button" aria-label="Full screen (f)" style="width:24px;height:18px;font-size:9px">FS</button>' +
              '<input id="ctrl-seek" type="range" aria-label="Seek slider" min="0" max="100" value="25" style="width:40px;height:14px">' +
              '<div style="display:none"><button id="closed-menu-item">Quality 1080p</button></div>' +
            '</div>' +
            '<span id="ad-badge" class="ytp-ad-simple-ad-badge" style="position:absolute;left:4px;top:4px;font-size:10px;background:#fff">Ad 1 of 2 · 0:15</span>' +
            '<button id="skip-ad" class="ytp-skip-ad-button" style="position:absolute;right:4px;bottom:4px;width:64px;height:22px;font-size:10px" onclick="window._adSkipped=(window._adSkipped||0)+1;if(window._adSkipped===1){document.getElementById(\\'ad-badge\\').textContent=\\'Sponsored (2 of 2) · 0:08\\';}else{document.getElementById(\\'player\\').classList.remove(\\'ad-showing\\');document.getElementById(\\'ad-badge\\').style.display=\\'none\\';document.getElementById(\\'close-ad\\').style.display=\\'none\\';document.getElementById(\\'ad-countdown\\').style.display=\\'none\\';this.style.display=\\'none\\';}">Skip Ad</button>' +
            '<button id="close-ad" class="ytp-ad-overlay-close-button" aria-label="Close ad" style="position:absolute;right:4px;top:4px;width:20px;height:20px;font-size:10px" onclick="window._adClosed=true;this.style.display=\\'none\\'">×</button>' +
            '<div id="ad-countdown" class="ytp-ad-preview-text" style="position:absolute;left:4px;bottom:4px;width:58px;height:16px;font-size:10px;background:#fff">Skip in 4</div>' +
            '<button id="hidden-skip" class="ytp-skip-ad-button" style="position:absolute;left:4px;top:24px;width:50px;height:18px;opacity:0">Skip Ad</button>' +
          '</div>' +
          '<button id="page-close" style="position:absolute;left:10px;top:320px;width:60px;height:24px">Close</button>' +
          '<script>' +
            'window._keys=[];window.addEventListener("keydown",(e)=>window._keys.push(e.key));' +
            'const c=document.getElementById("chart").getContext("2d");c.fillStyle="rgb(255,255,0)";c.fillRect(0,0,90,60);' +
            'const vc=document.createElement("canvas");vc.width=160;vc.height=90;const vx=vc.getContext("2d");vx.fillStyle="rgb(0,180,0)";vx.fillRect(0,0,160,90);' +
            'const vid=document.getElementById("clip");' +
            'const tr=vid.addTextTrack("captions","English","en");tr.mode="disabled";' +
            'if(typeof VTTCue==="function"){tr.addCue(new VTTCue(0,120,"Demo caption cue"));}' +
            'window._videoReady=false;' +
            '(function(){' +
              'const stream=vc.captureStream(15);' +
              'const rec=new MediaRecorder(stream,{mimeType:"video/webm"});' +
              'const chunks=[];' +
              'rec.ondataavailable=(e)=>{if(e.data&&e.data.size)chunks.push(e.data);};' +
              'rec.onstop=()=>{' +
                'stream.getTracks().forEach((t)=>t.stop());' +
                'vid.addEventListener("loadeddata",()=>{window._videoReady=true;},{once:true});' +
                'vid.src=URL.createObjectURL(new Blob(chunks,{type:"video/webm"}));' +
              '};' +
              'rec.start();' +
              'let tick=0;const iv=setInterval(()=>{vx.fillStyle=tick++%2?"rgb(0,200,0)":"rgb(0,180,0)";vx.fillRect(0,0,160,90);},50);' +
              'setTimeout(()=>{clearInterval(iv);rec.stop();},450);' +
            '})();' +
          '</script>' +
          '</body></html>';
        const step = (name) => console.log('[smoke] ' + name);
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        async function until(fn, label, ms = 5000) {
          const start = Date.now();
          while (Date.now() - start < ms) { if (await fn()) return; await wait(25); }
          throw new Error('Timed out: ' + label);
        }

        app.setPath('appData', ${JSON.stringify(directory)});
        app.setPath('userData', ${JSON.stringify(join(directory, 'user-cpu'))});
        app.disableHardwareAcceleration();
        app.on('window-all-closed', () => {});
        app.whenReady().then(async () => {
          const server = createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            if (req.url === '/two') return res.end('<title>Two</title><p>second page</p>');
            if (req.url === '/three') return res.end('<title>Three</title><p>third page</p>');
            res.end(PAGE);
          });
          await new Promise((r) => server.listen(0, '127.0.0.1', r));
          const base = 'http://127.0.0.1:' + server.address().port;
          const pushes = [];
          const settings = normalizeBrowserSettings({ maxActiveTabs: 2 });
          const manager = new BrowserTabManager({
            settings: () => settings,
            push: (channel, payload) => pushes.push({ channel, payload }),
            canCreateTabs: () => true,
            recorders: NOOP_RECORDER_FACTORY,
            platform: process.platform,
            clipboardWrite: () => {},
          });
          let shotSeq = 0;
          const agent = new BrowserAgentController(manager, () => settings.agentViewport, {
            saveAsset: async () => 'nemo-asset://capture/' + String(++shotSeq).padStart(32, '0') + '.png',
          });

          step('create tab and stream frames');
          const tabId = randomUUID();
          assert.ok(manager.createTab({ tabId, url: base + '/', viewport: { width: 800, height: 600, scaleFactor: 1 } }).ok);
          let framePort = null;
          const viewer = { postMessage: (channel, meta, ports) => { assert.equal(channel, BROWSER_IPC.framePort); assert.equal(meta.tabId, tabId); framePort = ports[0]; } };
          const attached = manager.attachView(tabId, viewer, { width: 800, height: 600, scaleFactor: 1 }, true);
          assert.ok(attached.ok, 'attach');
          assert.equal(attached.value.state.renderMode, 'cpu');
          const frames = [];
          framePort.on('message', (e) => {
            if (e.data.t === 'frame') {
              frames.push(e.data);
              framePort.postMessage({ t: 'ack', seq: e.data.seq });
            }
          });
          framePort.start();
          const host = manager.ensureHost(tabId);
          await until(() => host.title() === 'Fixture', 'fixture load');
          // BGRA: the fixture's blue background is [255, 0, 0, 255] near the bottom-center (clear of any scrollbar).
          const sampleOffset = (500 * 800 + 400) * 4;
          const blue = (f) => f.w === 800 && f.h === 600 && f.data.length === 800 * 600 * 4 &&
            f.data[sampleOffset] === 255 && f.data[sampleOffset + 1] === 0 && f.data[sampleOffset + 2] === 0;
          await until(() => frames.some(blue), 'full frame of the blue fixture');

          step('user click');
          for (const type of ['down', 'up']) manager.dispatchUserInput(tabId, { kind: 'mouse', type, x: 40, y: 25, button: 'left', buttons: type === 'down' ? ['left'] : [], clickCount: 1, modifiers: [] });
          await until(() => host.title() === 'painted', 'user click painted');
          await until(() => frames.some((f) => f.w < 800 || f.data[sampleOffset + 1] === 255), 'repaint after click');

          step('agent snapshot, type, click by ref');
          const snap = await agent.snapshot('sess-1', { tabId });
          assert.match(snap.text, /button "Paint" \\[ref=e\\d+\\]/);
          const ref = (label) => Object.entries(snap.refs).find(([, l]) => l === label)?.[0];
          const query = ref('textbox "Query"');
          assert.ok(query, 'query ref');
          await agent.type('sess-1', { tabId, ref: query, text: 'héllo wörld', expectLabel: 'textbox "Query"' });
          assert.equal(await host.wc.executeJavaScript('document.getElementById("q").value'), 'héllo wörld');
          assert.equal(manager.getState(tabId).control.mode, 'agent', 'agent holds the tab');
          await assert.rejects(agent.type('sess-1', { tabId, ref: ref('textbox "Password"'), text: 'secret' }), (e) => e.code === 'SENSITIVE_FIELD');
          assert.equal(await host.wc.executeJavaScript('document.getElementById("pw").value'), '', 'password untouched');

          step('agent hover, double-click, right-click, scroll, pressKey, waitFor, and history');
          const multi = ref('button "Multi"');
          const menuBtn = ref('button "Menu"');
          assert.ok(multi && menuBtn, 'multi/menu refs');
          await agent.click('sess-1', { tabId, ref: multi, clickCount: 2, button: 'left' });
          assert.equal(await host.wc.executeJavaScript('window._dbl === true'), true, 'double-click fired');
          const menusBefore = pushes.filter((p) => p.channel === BROWSER_IPC.contextMenu).length;
          await agent.click('sess-1', { tabId, ref: multi, button: 'right' });
          assert.equal(await host.wc.executeJavaScript('window._rclick === true'), true, 'right-click fired');
          assert.equal(pushes.filter((p) => p.channel === BROWSER_IPC.contextMenu).length, menusBefore, 'agent right-click does not open user context menu');
          await agent.hover('sess-1', { tabId, ref: menuBtn });
          const afterHover = await agent.snapshot('sess-1', { tabId });
          const asyncBtn = Object.entries(afterHover.refs).find(([, l]) => l === 'button "Trigger Async"')?.[0];
          assert.ok(asyncBtn, 'hover revealed menu button');
          await agent.click('sess-1', { tabId, ref: asyncBtn });
          const waited = await agent.waitFor('sess-1', { tabId, text: 'async ready', timeoutMs: 3000 });
          assert.equal(waited.matched, true, 'waitFor matched delayed DOM text');
          await agent.scroll('sess-1', { tabId, direction: 'down', amount: 400 });
          assert.ok((await host.wc.executeJavaScript('window.scrollY')) > 0, 'scroll moved viewport');
          await agent.scroll('sess-1', { tabId, direction: 'up', amount: 400 });
          await agent.pressKey('sess-1', { tabId, key: 'Escape' });
          assert.equal(await host.wc.executeJavaScript('window._keys.includes("Escape")'), true, 'Escape key delivered');
          await assert.rejects(agent.pressKey('sess-1', { tabId, key: 'v', modifiers: ['control'] }), (e) => e.code === 'POLICY_BLOCKED');

          step('agent element screenshots of img, alt="" below-fold img, canvas, and svg');
          const mediaSnap = await agent.snapshot('sess-1', { tabId });
          const centerBgra = (b64) => {
            const img = nativeImage.createFromBuffer(Buffer.from(b64, 'base64'));
            const sz = img.getSize();
            const bm = img.toBitmap();
            const off = ((Math.floor(sz.height / 2) * sz.width) + Math.floor(sz.width / 2)) * 4;
            return { w: sz.width, h: sz.height, bgra: [bm[off], bm[off + 1], bm[off + 2], bm[off + 3]] };
          };
          const heroRef = Object.entries(mediaSnap.refs).find(([, l]) => l === 'image "Red Hero"')?.[0];
          const chartRef = Object.entries(mediaSnap.refs).find(([, l]) => l.includes('Yellow Chart'))?.[0];
          const unnamedImages = Object.entries(mediaSnap.refs).filter(([, l]) => l === 'image').map(([r]) => r);
          assert.ok(heroRef && chartRef && unnamedImages.length >= 2, 'media refs present: ' + JSON.stringify(mediaSnap.refs));
          const heroShot = await agent.screenshot('sess-1', { tabId, ref: heroRef, expectLabel: 'image "Red Hero"' });
          assert.equal(heroShot.ref, heroRef);
          const heroPx = centerBgra(heroShot.dataBase64);
          assert.deepEqual(heroPx, { w: 120, h: 80, bgra: [0, 0, 255, 255] }, 'Red Hero img captured accurately');
          const heroCapturePush = [...pushes].reverse().find((p) => p.channel === BROWSER_IPC.screenshotCapture);
          assert.ok(heroCapturePush, 'screenshotCapture IPC pushed for element screenshot');
          assert.deepEqual(heroCapturePush.payload.rect, { x: 300, y: 20, width: 120, height: 80 }, 'screenshotCapture rect matches element viewport bounds');
          const chartShot = await agent.screenshot('sess-1', { tabId, ref: chartRef });
          const chartPx = centerBgra(chartShot.dataBase64);
          assert.deepEqual(chartPx, { w: 90, h: 60, bgra: [0, 255, 255, 255] }, 'Yellow Chart canvas captured accurately');
          // Verify both the alt="" below-fold magenta img (100x70) and the cyan svg (80x60) capture cleanly.
          const unnamedResults = [];
          for (const r of unnamedImages) {
            const s = await agent.screenshot('sess-1', { tabId, ref: r });
            unnamedResults.push(centerBgra(s.dataBase64));
          }
          assert.ok(
            unnamedResults.some((p) => p.w === 100 && p.h === 70 && p.bgra[0] === 255 && p.bgra[1] === 0 && p.bgra[2] === 255),
            'below-fold alt="" magenta img captured accurately: ' + JSON.stringify(unnamedResults),
          );
          assert.ok(
            unnamedResults.some((p) => p.w === 80 && p.h === 60 && p.bgra[0] === 255 && p.bgra[1] === 255 && p.bgra[2] === 0),
            'cyan svg captured accurately: ' + JSON.stringify(unnamedResults),
          );

          step('agent HTML5 video hook: isolated world, playback control, seek, step_frame, captions, events, and frame capture');
          await until(async () => (await host.wc.executeJavaScript('window._videoReady === true')) === true, 'video blob loaded');
          const vidState0 = await agent.videoState('sess-1', { tabId });
          assert.equal(vidState0.videos.length, 1, 'found HTML5 video');
          const v0 = vidState0.videos[0];
          assert.equal(v0.label, 'video "Demo Clip"');
          assert.ok(v0.ref, 'video has a RefTable ref');
          assert.equal(v0.sourceType, 'blob');
          assert.equal(v0.textTracks.length, 1, 'textTrack discovered');
          assert.equal(await host.wc.executeJavaScript('typeof window.__valkadeVideoHook'), 'undefined', 'video hook stays invisible to page main world');

          const played = await agent.videoControl('sess-1', { tabId, ref: v0.ref, action: 'play' });
          assert.equal(played.video.paused, false, 'video play succeeded with userGesture');
          assert.ok(played.video.recentEvents.some((e) => e.type === 'play'), 'play event recorded by hook');

          const rated = await agent.videoControl('sess-1', { tabId, ref: v0.ref, action: 'set_rate', rate: 1.5 });
          assert.equal(rated.video.playbackRate, 1.5, 'playbackRate updated');

          const vol = await agent.videoControl('sess-1', { tabId, ref: v0.ref, action: 'set_volume', volume: 0.4 });
          assert.equal(vol.video.volume, 0.4, 'volume updated');

          const sought = await agent.videoControl('sess-1', { tabId, ref: v0.ref, action: 'seek', timeSeconds: 0.1 });
          assert.ok(sought.video.currentTime >= 0.05, 'video seek moved currentTime');

          const stepped = await agent.videoControl('sess-1', { tabId, ref: v0.ref, action: 'step_frame', frames: 3 });
          assert.equal(stepped.video.paused, true, 'step_frame pauses playback');
          assert.ok(stepped.video.recentEvents.some((e) => e.type === 'seeked'), 'seeked event recorded by hook');

          const caps = await agent.videoControl('sess-1', { tabId, ref: v0.ref, action: 'captions', captionsMode: 'showing', captionsTrack: 'en' });
          assert.equal(caps.video.textTracks[0].mode, 'showing', 'captions track enabled');
          assert.ok(caps.video.activeCues.some((c) => c.text.includes('Demo caption cue')), 'active caption cue read');

          const vidShot = await agent.screenshot('sess-1', { tabId, ref: v0.ref });
          const vidPx = centerBgra(vidShot.dataBase64);
          assert.equal(vidPx.w, 160, 'video element screenshot width');
          assert.equal(vidPx.h, 90, 'video element screenshot height');

          step('agent video overlays: detect sequential 2-ad pod, skip_ad, ad_close, countdown, ignore hidden/distant close, and step through pod');
          const ov1 = await agent.videoOverlays('sess-1', { tabId });
          assert.equal(ov1.adDetected, true, 'adDetected is true');
          assert.deepEqual(ov1.adPod, { current: 1, total: 2, remainingAfterCurrent: 1 }, 'parsed Ad 1 of 2 pod');
          assert.equal(ov1.adRemainingSeconds, 15, 'parsed 0:15 remaining');
          assert.equal(ov1.videos.length, 1, 'video overlay group returned');
          const ovList = ov1.videos[0].overlays;
          const skipBtn = ovList.find((o) => o.kind === 'skip_ad' && o.actionable);
          const closeBtn = ovList.find((o) => o.kind === 'ad_close' && o.actionable);
          const countdown = ovList.find((o) => o.kind === 'ad_countdown');
          assert.ok(skipBtn && skipBtn.ref, 'clickable skip_ad ref detected: ' + JSON.stringify(ovList));
          assert.ok(closeBtn && closeBtn.ref, 'clickable ad_close ref detected: ' + JSON.stringify(ovList));
          assert.ok(countdown && !countdown.actionable && countdown.countdownSeconds === 4, 'ad_countdown parsed 4s');
          assert.equal(ovList.filter((o) => o.kind === 'skip_ad').length, 1, 'opacity:0 hidden skip button excluded');
          assert.equal(ovList.filter((o) => o.kind === 'ad_close').length, 1, 'distant page Close button excluded');
          await agent.click('sess-1', { tabId, ref: skipBtn.ref });
          assert.equal(await host.wc.executeJavaScript('window._adSkipped'), 1, 'first skip transitioned to Ad 2 of 2');

          const ov2 = await agent.videoOverlays('sess-1', { tabId });
          assert.equal(ov2.adDetected, true, 'adDetected remains true for Ad 2 of 2');
          assert.deepEqual(ov2.adPod, { current: 2, total: 2, remainingAfterCurrent: 0 }, 'parsed Sponsored (2 of 2) pod');
          assert.equal(ov2.adRemainingSeconds, 8, 'parsed 0:08 remaining');
          const skipBtn2 = ov2.videos[0].overlays.find((o) => o.kind === 'skip_ad' && o.actionable);
          assert.ok(skipBtn2 && skipBtn2.ref, 'Ad 2 skip_ad ref detected');
          await agent.click('sess-1', { tabId, ref: skipBtn2.ref });
          assert.equal(await host.wc.executeJavaScript('window._adSkipped'), 2, 'second skip cleared ad pod');

          const ov3 = await agent.videoOverlays('sess-1', { tabId });
          assert.equal(ov3.adDetected, false, 'adDetected cleared after sequential pod finished: ' + JSON.stringify(ov3));
          assert.equal(ov3.adPod, undefined, 'adPod cleared after sequential pod finished');

          step('agent video_state custom control schema: hover-hidden discovery -> hover reveal -> click settings ref');
          // Move pointer off player so auto-hide engages (as in a real player when user isn't hovering).
          await agent.hover('sess-1', { tabId, ref: ref('button "Paint"') });
          const hiddenVidState = await agent.videoState('sess-1', { tabId, ref: v0.ref });
          const hiddenControls = hiddenVidState.videos[0].controls;
          assert.equal(hiddenControls.controlsAutoHidden, true, 'videoState detected auto-hidden custom controls');
          const playCtrl0 = hiddenControls.items.find((c) => c.kind === 'play_pause');
          const settingsCtrl0 = hiddenControls.items.find((c) => c.kind === 'settings');
          const fsCtrl0 = hiddenControls.items.find((c) => c.kind === 'fullscreen');
          const seekCtrl0 = hiddenControls.items.find((c) => c.kind === 'seek_bar');
          assert.ok(playCtrl0 && playCtrl0.visibility === 'hover_hidden' && playCtrl0.shortcut === 'k', 'play_pause shortcut & hover_hidden detected');
          assert.ok(settingsCtrl0 && settingsCtrl0.ref && settingsCtrl0.visibility === 'hover_hidden' && settingsCtrl0.expanded === false, 'settings control detected');
          assert.ok(fsCtrl0 && fsCtrl0.shortcut === 'f', 'fullscreen shortcut detected');
          assert.ok(seekCtrl0 && seekCtrl0.valueNow === 25, 'seek_bar slider value detected');
          assert.equal(hiddenControls.items.some((c) => c.kind === 'quality'), false, 'display:none closed submenu excluded');
          await agent.hover('sess-1', { tabId, ref: v0.ref });
          const afterHoverVid = await agent.videoState('sess-1', { tabId, ref: v0.ref });
          const settingsCtrl1 = afterHoverVid.videos[0].controls.items.find((c) => c.kind === 'settings');
          assert.ok(settingsCtrl1 && settingsCtrl1.visibility === 'visible', 'hover revealed custom controls');
          await agent.click('sess-1', { tabId, ref: settingsCtrl1.ref });
          assert.equal(await host.wc.executeJavaScript('window._settingsOpened === true'), true, 'clicking custom settings ref worked');

          step('take-over');
          manager.dispatchUserInput(tabId, { kind: 'key', type: 'down', key: 'x', code: 'KeyX', modifiers: [], repeat: false });
          assert.equal(manager.getState(tabId).control.userHold, true);
          await assert.rejects(agent.click('sess-1', { tabId, ref: ref('button "Paint"') }), (e) => e.code === 'USER_HAS_CONTROL');
          assert.equal(await host.wc.executeJavaScript('document.getElementById("q").value'), 'héllo wörld', 'take-over key was swallowed');
          manager.control(tabId, 'release-to-agent');

          step('navigation policy');
          await assert.rejects(agent.navigate('sess-1', { tabId, url: 'http://10.0.0.1/' }), (e) => e.code === 'POLICY_BLOCKED');
          await assert.rejects(agent.navigate('sess-1', { tabId, url: 'file:///C:/Windows/win.ini' }), (e) => e.code === 'POLICY_BLOCKED');
          assert.equal(manager.navigateFromAddressBar(tabId, 'file:///C:/Windows/win.ini').ok, false);
          const nav = await agent.navigate('sess-1', { tabId, url: base + '/two' });
          assert.equal(nav.title, 'Two');
          assert.equal(nav.httpStatus, 200);
          await assert.rejects(agent.click('sess-1', { tabId, ref: query }), (e) => e.code === 'STALE_REF');
          const backRes = await agent.history('sess-1', { tabId, action: 'back' });
          assert.equal(backRes.navigated, true, 'history back navigated');
          assert.equal(backRes.title, 'Fixture', 'history back returned to Fixture');
          const fwdRes = await agent.history('sess-1', { tabId, action: 'forward' });
          assert.equal(fwdRes.navigated, true, 'history forward navigated');
          assert.equal(fwdRes.title, 'Two', 'history forward returned to Two');
          const reloadRes = await agent.history('sess-1', { tabId, action: 'reload' });
          assert.equal(reloadRes.navigated, true, 'history reload succeeded');
          assert.equal(reloadRes.title, 'Two');

          step('window.open opens a managed tab');
          await agent.navigate('sess-1', { tabId, url: base + '/' });
          const fresh = await agent.snapshot('sess-1', { tabId });
          const pop = Object.entries(fresh.refs).find(([, l]) => l === 'button "Popup"')[0];
          await agent.click('sess-1', { tabId, ref: pop });
          await until(() => pushes.some((p) => p.channel === BROWSER_IPC.tabOpened), 'popup tab');
          const opened = pushes.find((p) => p.channel === BROWSER_IPC.tabOpened).payload;
          assert.equal(opened.openerTabId, tabId);
          assert.ok(manager.listTabs().length === 2);

          step('resize follows the panel, beyond 2560 px wide');
          manager.setViewport(tabId, { width: 640, height: 480, scaleFactor: 1 });
          await until(() => frames.some((f) => f.fw === 640 && f.fh === 480), 'resized frame');
          manager.setViewport(tabId, { width: 4800, height: 1900, scaleFactor: 1 });
          await until(() => frames.some((f) => f.fw === 4800 && f.fh === 1900 && f.x === 0 && f.w === 4800), 'ultrawide full frame');
          assert.equal(await manager.ensureHost(tabId).wc.executeJavaScript('innerWidth + "x" + innerHeight'), '4800x1900');

          step('a view on another display scale recreates the page at that scale');
          let rescaledPort = null;
          const hiDpiViewer = { postMessage: (_c, _m, ports) => { rescaledPort = ports[0]; } };
          assert.ok(manager.attachView(tabId, hiDpiViewer, { width: 700, height: 500, scaleFactor: 2 }, true).ok);
          const hiDpiFrames = [];
          rescaledPort.on('message', (e) => {
            if (e.data.t === 'frame') {
              hiDpiFrames.push(e.data);
              rescaledPort.postMessage({ t: 'ack', seq: e.data.seq });
            }
          });
          rescaledPort.start();
          await until(() => hiDpiFrames.some((f) => f.fw === 1400 && f.fh === 1000 && f.scale === 2), 'frames at scale 2');
          const rescaled = manager.ensureHost(tabId);
          await until(() => rescaled.title() === 'Fixture', 'page reopened after rescale');
          assert.equal(await rescaled.wc.executeJavaScript('innerWidth + "x" + innerHeight + "@" + devicePixelRatio'), '700x500@2');
          const hiDpiSnap = await agent.snapshot('sess-1', { tabId });
          const hiDpiHeroRef = Object.entries(hiDpiSnap.refs).find(([, l]) => l === 'image "Red Hero"')?.[0];
          assert.ok(hiDpiHeroRef, '2x DPR hero ref');
          assert.match(hiDpiSnap.text, /image "Red Hero" \\[ref=e\\d+\\] \\[120x80\\]/, '2x DPR snapshot reports CSS dimensions');
          const hiDpiHeroShot = await agent.screenshot('sess-1', { tabId, ref: hiDpiHeroRef });
          assert.deepEqual(centerBgra(hiDpiHeroShot.dataBase64), { w: 240, h: 160, bgra: [0, 0, 255, 255] }, '2x DPR element screenshot renders at crisp 2x resolution');

          step('tab deloading preserves navigation history and reclaims host windows (explicit + LRU)');
          manager.control(tabId, 'take-over');
          manager.control(tabId, 'release-to-agent');
          manager.navigateFromAddressBar(tabId, base + '/two');
          await until(() => rescaled.title() === 'Two', 'navigate to /two');
          manager.navigateFromAddressBar(tabId, base + '/three');
          await until(() => rescaled.title() === 'Three', 'navigate to /three');
          manager.history(tabId, 'back');
          await until(() => rescaled.title() === 'Two', 'back to /two');
          const unloadEvents = [];
          rescaledPort.on('message', (e) => { if (e.data.t === 'unloaded') unloadEvents.push(e.data); });
          manager.setVisible(tabId, false);
          assert.equal(manager.unloadTab(tabId), true, 'deload background tab');
          await until(() => unloadEvents.length === 1, 'viewer notified of unload');
          await until(() => BrowserWindow.getAllWindows().length === 0, 'host window destroyed on deload');
          const sleeping = manager.getState(tabId);
          assert.equal(sleeping.unloaded, true);
          assert.equal(sleeping.canGoBack, true);
          assert.equal(sleeping.canGoForward, true);
          assert.equal(sleeping.url, base + '/two');
          // Wake tab and verify full back/forward history survived deloading!
          const woken = manager.ensureHost(tabId);
          await until(() => woken.title() === 'Two', 'restored /two after wake');
          assert.equal(woken.wc.navigationHistory.canGoBack(), true, 'canGoBack survived deload');
          assert.equal(woken.wc.navigationHistory.canGoForward(), true, 'canGoForward survived deload');

          // LRU eviction when maxActiveTabs=2 is exceeded by a 3rd background tab.
          const extraId = randomUUID();
          assert.ok(manager.createTab({ tabId: extraId, url: base + '/three' }).ok);
          manager.ensureHost(opened.tab.tabId);
          manager.ensureHost(extraId);
          assert.ok(manager.liveHostCount() <= 2, 'LRU cap kept live hosts <= maxActiveTabs');

          step('hidden hosts, teardown');
          for (const win of BrowserWindow.getAllWindows()) assert.equal(win.isVisible(), false, 'host stays hidden');
          manager.destroyAll();
          await wait(100);
          assert.equal(BrowserWindow.getAllWindows().length, 0, 'no host windows left');
          server.close();
          console.log('BROWSER_SMOKE_CPU_OK');
          app.exit(0);
        }).catch((error) => { console.error(error); app.exit(1); });
      `,
    },
    outfile: cpuEntry,
    platform: 'node',
    format: 'cjs',
    bundle: true,
    packages: 'external',
    logLevel: 'warning',
  });

  runElectron(cpuEntry, 'BROWSER_SMOKE_CPU_OK', 'CPU + deloading');

  // ---- Pass 2: Real GPU shared-texture zero-copy pipeline (sandboxed viewer + live IPC pushes) ----
  buildSync({
    stdin: {
      resolveDir: root,
      sourcefile: 'gpu-preload.ts',
      loader: 'ts',
      contents: `
        import { contextBridge, ipcRenderer, sharedTexture } from 'electron';
        import { createBrowserApi } from './src/preload/apis/browser-api';
        import { installBrowserFramePortRelay } from './src/preload/apis/browser-frame-port-relay';
        const supported = installBrowserFramePortRelay(ipcRenderer, sharedTexture);
        contextBridge.exposeInMainWorld('gpuSmoke', {
          ...createBrowserApi(ipcRenderer, supported),
          report: (msg: unknown) => ipcRenderer.send('gpu-smoke-report', msg),
        });
      `,
    },
    outfile: gpuPreload,
    platform: 'browser',
    format: 'cjs',
    external: ['electron'],
    bundle: true,
    logLevel: 'warning',
  });

  writeFileSync(gpuHtml, `<!doctype html><html><body>
    <canvas id="c" width="10" height="10"></canvas>
    <script>
      const canvas = document.getElementById('c');
      const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, preserveDrawingBuffer: true });
      const vs = gl.createShader(gl.VERTEX_SHADER);
      gl.shaderSource(vs, '#version 300 es\\nin vec2 p;out vec2 uv;void main(){uv=vec2((p.x+1.0)*0.5,(1.0-p.y)*0.5);gl_Position=vec4(p,0,1);}');
      gl.compileShader(vs);
      const fs = gl.createShader(gl.FRAGMENT_SHADER);
      gl.shaderSource(fs, '#version 300 es\\nprecision mediump float;uniform sampler2D s;in vec2 uv;out vec4 o;void main(){o=vec4(texture(s,uv).rgb,1.0);}');
      gl.compileShader(fs);
      const prog = gl.createProgram();
      gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog);
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1,1,-1,-1,1,1,1]), gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(prog, 'p');
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

      window.__gpuCursors = [];
      window.__gpuStates = [];
      window.gpuSmoke.onBrowserCursor((ev) => window.__gpuCursors.push(ev.cursor));
      window.gpuSmoke.onBrowserTabState((st) => window.__gpuStates.push({ url: st.url, title: st.title }));

      window.addEventListener('message', (ev) => {
        if (!ev.data || ev.data.type !== 'valkade:browser-shared-frame') return;
        const vf = ev.data.frame;
        try {
          const w = vf.visibleRect ? vf.visibleRect.width : vf.codedWidth;
          const h = vf.visibleRect ? vf.visibleRect.height : vf.codedHeight;
          canvas.width = w; canvas.height = h;
          gl.bindTexture(gl.TEXTURE_2D, tex);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, vf);
          gl.viewport(0, 0, w, h);
          gl.useProgram(prog);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
          const px = new Uint8Array(4);
          gl.readPixels(w - 2, 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
          window.gpuSmoke.report({ seq: ev.data.seq, w, h, scale: ev.data.scale, px: Array.from(px) });
        } finally {
          vf.close();
        }
      });
    </script>
  </body></html>`);

  buildSync({
    stdin: {
      resolveDir: root,
      sourcefile: 'browser-smoke-gpu.ts',
      contents: `
        import { app, BrowserWindow, ipcMain } from 'electron';
        import { strict as assert } from 'node:assert';
        import { createServer } from 'node:http';
        import { randomUUID } from 'node:crypto';
        import { BrowserTabManager } from './src/main/browser/browser-tab-manager';
        import { isGpuSharedTextureSupported } from './src/main/browser/browser-host-window';
        import { NOOP_RECORDER_FACTORY } from './src/main/browser/recording/recorder';
        import { normalizeBrowserSettings } from './src/shared/browser/browser-settings';

        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        async function until(fn, label, ms = 6000) {
          const start = Date.now();
          while (Date.now() - start < ms) { if (await fn()) return; await wait(25); }
          throw new Error('Timed out: ' + label);
        }

        app.setPath('appData', ${JSON.stringify(directory)});
        app.setPath('userData', ${JSON.stringify(join(directory, 'user-gpu'))});
        app.on('window-all-closed', () => {});
        app.whenReady().then(async () => {
          if (!isGpuSharedTextureSupported(true)) {
            console.log('[smoke-gpu] hardware GPU unavailable in this environment; skipping GPU shared-texture pass');
            console.log('BROWSER_SMOKE_GPU_OK');
            app.exit(0);
            return;
          }
          const server = createServer((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(
              '<!doctype html><html><head><title>GpuFixture</title></head><body style="margin:0;background:rgb(12,34,250)">' +
              '<button id="go" style="position:absolute;left:10px;top:10px;width:120px;height:40px;cursor:pointer" onclick="document.body.style.background=\\'rgb(10,220,40)\\';document.title=\\'gpu-green\\'">Go</button>' +
              '<input id="txt" style="position:absolute;left:160px;top:10px;width:120px;height:40px;cursor:text" value="hi"/>' +
              '<div id="grab" style="position:absolute;left:300px;top:10px;width:120px;height:40px;cursor:grab">grab</div>' +
              '</body></html>'
            );
          });
          await new Promise((r) => server.listen(0, '127.0.0.1', r));
          const base = 'http://127.0.0.1:' + server.address().port;

          const viewer = new BrowserWindow({
            show: false,
            width: 800,
            height: 600,
            webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, preload: ${JSON.stringify(gpuPreload)} },
          });
          await viewer.loadFile(${JSON.stringify(gpuHtml)});
          const reports = [];
          ipcMain.on('gpu-smoke-report', (_e, msg) => reports.push(msg));

          const supportsSharedTexture = await viewer.webContents.executeJavaScript('window.gpuSmoke.browserSupportsSharedTexture === true');
          assert.equal(supportsSharedTexture, true, 'sandboxed preload enables sharedTexture receiver');

          const settings = normalizeBrowserSettings({ hardwareAcceleration: true });
          const manager = new BrowserTabManager({
            settings: () => settings,
            push: (channel, payload) => {
              if (!viewer.isDestroyed()) viewer.webContents.send(channel, payload);
            },
            canCreateTabs: () => true,
            recorders: NOOP_RECORDER_FACTORY,
            platform: process.platform,
            clipboardWrite: () => {},
          });

          const tabId = randomUUID();
          assert.ok(manager.createTab({ tabId, url: base + '/', viewport: { width: 500, height: 350, scaleFactor: 2 } }).ok);
          const attached = manager.attachView(tabId, viewer.webContents, { width: 500, height: 350, scaleFactor: 2 }, true, { supportsSharedTexture: true });
          assert.ok(attached.ok, 'gpu attach');
          assert.equal(attached.value.state.renderMode, 'gpu', 'host uses GPU shared textures');

          await until(() => reports.some((r) => r.w === 1000 && r.h === 700 && r.px[0] === 12 && r.px[1] === 34 && r.px[2] === 250), 'initial blue GPU VideoFrame rendered via WebGL2');
          console.log('[smoke-gpu] received blue GPU VideoFrame (1000x700 @ 2x)');

          // Verify main->renderer IPC pushes (cursor + tabState) keep working AFTER GPU sharedTexture delivery!
          manager.dispatchUserInput(tabId, { kind: 'mouse', type: 'move', x: 50, y: 25, button: 'left', buttons: [], clickCount: 0, modifiers: [] });
          await until(async () => (await viewer.webContents.executeJavaScript('window.__gpuCursors')).includes('hand'), 'cursor hand over button after GPU frame');
          manager.dispatchUserInput(tabId, { kind: 'mouse', type: 'move', x: 200, y: 25, button: 'left', buttons: [], clickCount: 0, modifiers: [] });
          await until(async () => (await viewer.webContents.executeJavaScript('window.__gpuCursors')).includes('text'), 'cursor text over input after GPU frame');
          manager.dispatchUserInput(tabId, { kind: 'mouse', type: 'move', x: 340, y: 25, button: 'left', buttons: [], clickCount: 0, modifiers: [] });
          await until(async () => (await viewer.webContents.executeJavaScript('window.__gpuCursors')).includes('grab'), 'cursor grab over div after GPU frame');
          console.log('[smoke-gpu] hover cursor IPC (hand/text/grab) delivered cleanly after GPU frames');

          for (const type of ['down', 'up']) {
            manager.dispatchUserInput(tabId, { kind: 'mouse', type, x: 40, y: 25, button: 'left', buttons: type === 'down' ? ['left'] : [], clickCount: 1, modifiers: [] });
          }
          await until(() => reports.some((r) => r.px[0] === 10 && r.px[1] === 220 && r.px[2] === 40), 'green GPU VideoFrame after click');
          await until(async () => (await viewer.webContents.executeJavaScript('window.__gpuStates')).some((s) => s.title === 'gpu-green'), 'tab-state IPC delivered after click');
          console.log('[smoke-gpu] received green GPU VideoFrame and tab-state IPC after click');

          manager.destroyAll();
          viewer.destroy();
          await wait(100);
          assert.equal(BrowserWindow.getAllWindows().length, 0, 'no windows left');
          server.close();
          console.log('BROWSER_SMOKE_GPU_OK');
          app.exit(0);
        }).catch((error) => { console.error(error); app.exit(1); });
      `,
    },
    outfile: gpuEntry,
    platform: 'node',
    format: 'cjs',
    bundle: true,
    packages: 'external',
    logLevel: 'warning',
  });

  runElectron(gpuEntry, 'BROWSER_SMOKE_GPU_OK', 'GPU shared textures');
  console.log('BROWSER_SMOKE_OK');
} finally {
  rmSync(directory, { recursive: true, force: true });
}
