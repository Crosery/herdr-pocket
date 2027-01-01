import { Permissions } from '@kit.AbilityKit';
import { webview } from '@kit.ArkWeb';
import { PocketHarmonyBridge } from '../bridge/PocketHarmonyBridge';

const LOCAL_ORIGIN: string = 'https://app.herdrpocket.local';

interface MimeMeta {
  mime: string;
  isText: boolean;
}

function mimeForPath(path: string): MimeMeta {
  const lower: string = path.toLowerCase();
  if (lower.endsWith('.html') || lower.endsWith('.htm')) {
    return { mime: 'text/html', isText: true };
  }
  if (lower.endsWith('.js') || lower.endsWith('.mjs')) {
    return { mime: 'text/javascript', isText: true };
  }
  if (lower.endsWith('.css')) {
    return { mime: 'text/css', isText: true };
  }
  if (lower.endsWith('.json')) {
    return { mime: 'application/json', isText: true };
  }
  if (lower.endsWith('.webmanifest')) {
    return { mime: 'application/manifest+json', isText: true };
  }
  if (lower.endsWith('.svg')) {
    return { mime: 'image/svg+xml', isText: true };
  }
  if (lower.endsWith('.mp4')) {
    return { mime: 'video/mp4', isText: false };
  }
  if (lower.endsWith('.webm')) {
    return { mime: 'video/webm', isText: false };
  }
  if (lower.endsWith('.woff2')) {
    return { mime: 'font/woff2', isText: false };
  }
  if (lower.endsWith('.woff')) {
    return { mime: 'font/woff', isText: false };
  }
  if (lower.endsWith('.ttf')) {
    return { mime: 'font/ttf', isText: false };
  }
  if (lower.endsWith('.webp')) {
    return { mime: 'image/webp', isText: false };
  }
  if (lower.endsWith('.png')) {
    return { mime: 'image/png', isText: false };
  }
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
    return { mime: 'image/jpeg', isText: false };
  }
  if (lower.endsWith('.ico')) {
    return { mime: 'image/x-icon', isText: false };
  }
  return { mime: 'application/octet-stream', isText: false };
}

function resolveRawPath(requestUrl: string): string | null {
  if (!requestUrl.startsWith(LOCAL_ORIGIN)) {
    return null;
  }
  let tail: string = requestUrl.slice(LOCAL_ORIGIN.length);
  const qIdx: number = tail.indexOf('?');
  if (qIdx >= 0) {
    tail = tail.slice(0, qIdx);
  }
  const hIdx: number = tail.indexOf('#');
  if (hIdx >= 0) {
    tail = tail.slice(0, hIdx);
  }
  tail = tail.replace(/^\/+/, '');
  if (tail.length === 0) {
    return 'index.html';
  }
  try {
    tail = decodeURIComponent(tail);
  } catch (_err) {
    // keep raw path if percent encoding is malformed
  }
  if (tail.includes('..')) {
    return null;
  }
  return tail;
}

interface ByteRangeResult {
  valid: boolean;
  start: number;
  end: number;
}

function parseByteRange(rangeHeader: string, totalLength: number): ByteRangeResult {
  if (totalLength <= 0) {
    return { valid: false, start: 0, end: 0 };
  }
  const match: RegExpExecArray | null = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) {
    return { valid: false, start: 0, end: 0 };
  }
  const rawStart: string = match[1] ?? '';
  const rawEnd: string = match[2] ?? '';
  if (!rawStart && !rawEnd) {
    return { valid: false, start: 0, end: 0 };
  }
  let start: number = 0;
  let end: number = totalLength - 1;
  if (!rawStart) {
    const suffix: number = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) {
      return { valid: false, start: 0, end: 0 };
    }
    start = Math.max(0, totalLength - suffix);
  } else {
    start = Number(rawStart);
    if (!Number.isFinite(start) || start < 0 || start >= totalLength) {
      return { valid: false, start: 0, end: 0 };
    }
    if (rawEnd) {
      const parsedEnd: number = Number(rawEnd);
      if (!Number.isFinite(parsedEnd) || parsedEnd < start) {
        return { valid: false, start: 0, end: 0 };
      }
      end = Math.min(totalLength - 1, parsedEnd);
    }
  }
  return { valid: start <= end, start: start, end: end };
}

function cacheControlForRawPath(relPath: string | null): string {
  if (!relPath) {
    return 'no-cache';
  }
  const lower: string = relPath.toLowerCase();
  if (lower === 'index.html' || lower.endsWith('.html') || lower.endsWith('.htm') || lower.endsWith('.webmanifest')) {
    return 'no-cache';
  }
  // Allow ArkWeb V8 bytecode & HTTP cache for content-hashed/static local rawfile resources.
  return 'public, max-age=31536000, immutable';
}

function findRequestHeader(reqHeaders: Array<Header>, keyLower: string): string | null {
  for (let i = 0; i < reqHeaders.length; i += 1) {
    const h: Header | undefined = reqHeaders[i];
    if (h && h.headerKey && h.headerKey.toLowerCase() === keyLower) {
      return h.headerValue ?? '';
    }
  }
  return null;
}

const MAX_WEB_RECOVERY_ATTEMPTS: number = 5;
const BACK_JS_TIMEOUT_MS: number = 250;

const PROXY_SYNC_METHODS: Array<string> = [
  'platform',
  'deviceName',
  'appVersion',
  'getPref',
  'setPref',
  'deletePref',
  'openExternal',
  'getSafeArea',
  'getKeyboardHeight',
  'consumePendingOpenUrl',
  'takePendingOpenUrl',
  'setTheme',
  'getTheme',
  'copyText',
];

const PROXY_ASYNC_METHODS: Array<string> = [
  'notify',
  'requestNotificationPermission',
  'requestMicrophone',
  'requestCamera',
];

@Entry
@Component
struct Index {
  @StorageProp('pocketIsDark') isDark: boolean = false;
  @State private recoveryExhausted: boolean = false;
  @State private downloadBanner: string = '';
  private controller: webview.WebviewController = new webview.WebviewController();
  private downloadDelegate: webview.WebDownloadDelegate = new webview.WebDownloadDelegate();
  private bridge: PocketHarmonyBridge = PocketHarmonyBridge.getInstance();
  private pageReady: boolean = false;
  private recoveryTimer: number = -1;
  private recoveryAttempts: number = 0;
  private downloadBannerTimer: number = -1;
  private backFallbackTimer: number = -1;
  private backSeq: number = 0;

  private clearRecoveryTimer(): void {
    if (this.recoveryTimer >= 0) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = -1;
    }
  }

  private clearDownloadBannerTimer(): void {
    if (this.downloadBannerTimer >= 0) {
      clearTimeout(this.downloadBannerTimer);
      this.downloadBannerTimer = -1;
    }
  }

  private clearBackFallbackTimer(): void {
    if (this.backFallbackTimer >= 0) {
      clearTimeout(this.backFallbackTimer);
      this.backFallbackTimer = -1;
    }
  }

  private showDownloadStatus(message: string, autoHideMs: number): void {
    this.downloadBanner = message;
    this.clearDownloadBannerTimer();
    if (autoHideMs > 0) {
      this.downloadBannerTimer = setTimeout(() => {
        this.downloadBannerTimer = -1;
        this.downloadBanner = '';
      }, autoHideMs);
    }
  }

  private manualRetryLoad(): void {
    this.clearRecoveryTimer();
    this.recoveryAttempts = 0;
    this.recoveryExhausted = false;
    this.pageReady = false;
    try {
      this.controller.loadUrl(`${LOCAL_ORIGIN}/index.html`);
    } catch (_err) {
      try {
        this.controller.refresh();
      } catch (_refreshErr) {
        this.recoveryExhausted = true;
      }
    }
  }

  private runBackFallback(): void {
    try {
      if (this.controller.accessBackward()) {
        this.controller.backward();
        return;
      }
    } catch (_err) {
      // ignore web history back errors
    }
    this.bridge.moveAppToBackground();
  }

  private onRenderProcessExited(): void {
    this.scheduleWebRecovery();
  }

  private scheduleWebRecovery(): void {
    this.pageReady = false;
    // Detach live URL/metric listeners during renderer recovery so incoming OAuth callbacks
    // buffer in PocketHarmonyBridge.pendingUrl instead of being silently dropped.
    this.bridge.setOpenUrlListener(null);
    this.bridge.setSafeAreaListener(null);
    this.bridge.setKeyboardListener(null);
    if (this.recoveryTimer >= 0) {
      return;
    }
    if (this.recoveryAttempts >= MAX_WEB_RECOVERY_ATTEMPTS) {
      this.recoveryExhausted = true;
      return;
    }
    this.recoveryAttempts += 1;
    const delayMs: number = Math.min(4000, 400 * this.recoveryAttempts);
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = -1;
      try {
        this.controller.loadUrl(`${LOCAL_ORIGIN}/index.html`);
      } catch (_err) {
        try {
          this.controller.refresh();
        } catch (_refreshErr) {
          // ignore recovery retry errors
        }
      }
    }, delayMs);
  }

  private pushSafeArea(top: number, bottom: number): void {
    if (!this.pageReady) {
      return;
    }
    try {
      this.controller.runJavaScript(`window.__POCKET_SET_SAFE_AREA__&&window.__POCKET_SET_SAFE_AREA__(${top},${bottom})`);
    } catch (_err) {
      // ignore script bridge errors before load
    }
  }

  private pushKeyboard(heightDip: number, open: boolean): void {
    if (!this.pageReady) {
      return;
    }
    try {
      const h: number = Math.max(0, Math.round(heightDip));
      const flag: string = open && h > 0 ? 'true' : 'false';
      this.controller.runJavaScript(`window.__POCKET_SET_KEYBOARD__&&window.__POCKET_SET_KEYBOARD__(${h},${flag})`);
    } catch (_err) {
      // ignore script bridge errors before load
    }
  }

  private pushOpenUrl(url: string): void {
    if (!this.pageReady) {
      this.bridge.setOpenUrlListener(null);
      this.bridge.setPendingOpenUrl(url);
      return;
    }
    try {
      const encoded: string = JSON.stringify(url);
      this.controller.runJavaScript(
        `(function(u){if(typeof window.__POCKET_OPEN_URL__==='function'){window.__POCKET_OPEN_URL__(u);}else{window.__POCKET_PENDING_OPEN_URL__=u;}})(${encoded})`
      );
    } catch (_err) {
      // Buffer URL directly without detaching urlListener so subsequent OAuth/deep-link callbacks are never stranded.
      this.bridge.bufferPendingOpenUrl(url);
    }
  }

  private attachDownloadDelegate(): void {
    try {
      this.downloadDelegate.onBeforeDownload((item: webview.WebDownloadItem) => {
        try {
          const suggested: string = item.getSuggestedFileName() || '文件';
          const destPath: string = this.bridge.resolveDownloadPath(suggested);
          item.start(destPath);
          this.showDownloadStatus(`开始下载：${suggested}`, 2400);
        } catch (_err) {
          this.showDownloadStatus('下载启动失败，请重试', 4000);
        }
      });
      this.downloadDelegate.onDownloadUpdated((item: webview.WebDownloadItem) => {
        const name: string = item.getSuggestedFileName() || '文件';
        const percent: number = Math.max(0, Math.min(100, Math.round(item.getPercentComplete())));
        this.showDownloadStatus(`下载中：${name} (${percent}%)`, 0);
      });
      this.downloadDelegate.onDownloadFailed((item: webview.WebDownloadItem) => {
        const name: string = item.getSuggestedFileName() || '文件';
        this.showDownloadStatus(`下载失败：${name}`, 4500);
      });
      this.downloadDelegate.onDownloadFinish((item: webview.WebDownloadItem) => {
        const name: string = item.getSuggestedFileName() || '文件';
        this.showDownloadStatus(`下载完成：${name}`, 3500);
      });
      this.controller.setDownloadDelegate(this.downloadDelegate);
    } catch (_err) {
      // ignore download delegate registration errors on older SDKs
    }
  }

  aboutToDisappear(): void {
    this.clearRecoveryTimer();
    this.clearDownloadBannerTimer();
    this.clearBackFallbackTimer();
    this.bridge.setSafeAreaListener(null);
    this.bridge.setKeyboardListener(null);
    this.bridge.setOpenUrlListener(null);
    try {
      this.controller.deleteJavaScriptRegister('PocketHarmony');
    } catch (_err) {
      // ignore
    }
  }

  onBackPress(): boolean {
    if (this.recoveryExhausted) {
      return false;
    }
    if (!this.pageReady) {
      try {
        if (this.controller.accessBackward()) {
          this.controller.backward();
          return true;
        }
      } catch (_err) {
        // ignore
      }
      return false;
    }
    const seq: number = this.backSeq + 1;
    this.backSeq = seq;
    let settled: boolean = false;
    this.clearBackFallbackTimer();
    this.backFallbackTimer = setTimeout(() => {
      if (settled || this.backSeq !== seq) {
        return;
      }
      settled = true;
      this.backFallbackTimer = -1;
      this.runBackFallback();
    }, BACK_JS_TIMEOUT_MS);
    try {
      this.controller.runJavaScript(
        '(function(){try{return !!(window.__POCKET_HANDLE_BACK__&&window.__POCKET_HANDLE_BACK__());}catch(_e){return false;}})()',
        (err, result) => {
          if (settled || this.backSeq !== seq) {
            return;
          }
          settled = true;
          this.clearBackFallbackTimer();
          const handled: boolean = !err && result === 'true';
          if (!handled) {
            this.runBackFallback();
          }
        },
      );
      return true;
    } catch (_err) {
      if (this.backSeq !== seq) {
        return true;
      }
      settled = true;
      this.clearBackFallbackTimer();
      try {
        if (this.controller.accessBackward()) {
          this.controller.backward();
          return true;
        }
      } catch (_backErr) {
        // ignore
      }
      return false;
    }
  }

  build() {
    Stack({ alignContent: Alignment.Bottom }) {
      Web({ src: `${LOCAL_ORIGIN}/index.html`, controller: this.controller })
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .fileAccess(true)
        .mediaPlayGestureAccess(false)
        .mixedMode(MixedMode.None)
        .darkMode(WebDarkMode.Off)
        .backgroundColor(this.isDark ? '#0E0F12' : '#FFF6FA')
        .onInterceptRequest((event) => {
          if (!event) {
            return null;
          }
          const reqUrl: string = event.request.getRequestUrl();
          if (!reqUrl.startsWith(LOCAL_ORIGIN)) {
            return null;
          }
          const relPath: string | null = resolveRawPath(reqUrl);
          const response: WebResourceResponse = new WebResourceResponse();
          const cacheHeader: Header = { headerKey: 'Cache-Control', headerValue: cacheControlForRawPath(relPath) };
          const headers: Array<Header> = [cacheHeader];

          if (relPath) {
            const payload: ArrayBuffer | null = this.bridge.readRawFile(relPath);
            if (payload) {
              const meta: MimeMeta = mimeForPath(relPath);
              const totalLen: number = payload.byteLength;
              const reqHeaders: Array<Header> = event.request.getRequestHeader() ?? [];
              const rangeHeader: string | null = findRequestHeader(reqHeaders, 'range');
              headers.push({ headerKey: 'Accept-Ranges', headerValue: 'bytes' });

              if (rangeHeader) {
                const parsedRange: ByteRangeResult = parseByteRange(rangeHeader, totalLen);
                if (!parsedRange.valid) {
                  headers.push({ headerKey: 'Content-Range', headerValue: `bytes */${totalLen}` });
                  response.setResponseData('');
                  response.setResponseMimeType('text/plain');
                  response.setResponseEncoding('utf-8');
                  response.setResponseCode(416);
                  response.setReasonMessage('Range Not Satisfiable');
                  response.setResponseHeader(headers);
                  response.setResponseIsReady(true);
                  return response;
                }
                const slice: ArrayBuffer = payload.slice(parsedRange.start, parsedRange.end + 1);
                headers.push({
                  headerKey: 'Content-Range',
                  headerValue: `bytes ${parsedRange.start}-${parsedRange.end}/${totalLen}`,
                });
                headers.push({ headerKey: 'Content-Length', headerValue: `${slice.byteLength}` });
                response.setResponseData(slice);
                response.setResponseMimeType(meta.mime);
                if (meta.isText) {
                  response.setResponseEncoding('utf-8');
                }
                response.setResponseCode(206);
                response.setReasonMessage('Partial Content');
                response.setResponseHeader(headers);
                response.setResponseIsReady(true);
                return response;
              }

              headers.push({ headerKey: 'Content-Length', headerValue: `${totalLen}` });
              response.setResponseData(payload);
              response.setResponseMimeType(meta.mime);
              if (meta.isText) {
                response.setResponseEncoding('utf-8');
              }
              response.setResponseCode(200);
              response.setReasonMessage('OK');
              response.setResponseHeader(headers);
              response.setResponseIsReady(true);
              return response;
            }
          }

          response.setResponseData('Not Found');
          response.setResponseMimeType('text/plain');
          response.setResponseEncoding('utf-8');
          response.setResponseCode(404);
          response.setReasonMessage('Not Found');
          response.setResponseHeader(headers);
          response.setResponseIsReady(true);
          return response;
        })
        .onControllerAttached(() => {
          try {
            this.controller.registerJavaScriptProxy(
              this.bridge,
              'PocketHarmony',
              PROXY_SYNC_METHODS,
              PROXY_ASYNC_METHODS,
            );
          } catch (_err) {
            // ignore duplicate registration
          }
          this.attachDownloadDelegate();
        })
        .onPageEnd(() => {
          this.pageReady = true;
          this.recoveryAttempts = 0;
          this.recoveryExhausted = false;
          this.clearRecoveryTimer();
          this.bridge.setSafeAreaListener((top: number, bottom: number) => {
            this.pushSafeArea(top, bottom);
          });
          this.bridge.setKeyboardListener((heightDip: number, open: boolean) => {
            this.pushKeyboard(heightDip, open);
          });
          this.bridge.setOpenUrlListener((url: string) => {
            this.pushOpenUrl(url);
          });
          const pending: string = this.bridge.takePendingOpenUrl();
          if (pending) {
            this.pushOpenUrl(pending);
          }
        })
        .onRenderExited(() => {
          this.onRenderProcessExited();
        })
        .onErrorReceive((event) => {
          if (event && event.request && event.request.isMainFrame()) {
            this.scheduleWebRecovery();
          }
        })
        .onPermissionRequest((event) => {
          if (!event) {
            return;
          }
          const resources: Array<string> = event.request.getAccessibleResource();
          const needed: Array<Permissions> = [];
          for (let i = 0; i < resources.length; i += 1) {
            const res: string = resources[i] ?? '';
            if (res.includes('VIDEO_CAPTURE') && !needed.includes('ohos.permission.CAMERA')) {
              needed.push('ohos.permission.CAMERA');
            }
            if (res.includes('AUDIO_CAPTURE') && !needed.includes('ohos.permission.MICROPHONE')) {
              needed.push('ohos.permission.MICROPHONE');
            }
          }
          if (needed.length === 0) {
            event.request.deny();
            return;
          }
          this.bridge
            .requestPermissions(needed)
            .then((ok: boolean) => {
              if (ok) {
                event.request.grant(resources);
              } else {
                event.request.deny();
              }
            })
            .catch(() => {
              event.request.deny();
            });
        })
        .width('100%')
        .height('100%')

      if (this.recoveryExhausted) {
        Column({ space: 14 }) {
          Column({ space: 8 }) {
            Text('页面加载遇到问题')
              .fontSize(18)
              .fontWeight(FontWeight.Bold)
              .fontColor(this.isDark ? '#F4F4F5' : '#18181B')
            Text('渲染进程已多次重启，请点击下方按钮重新加载。')
              .fontSize(14)
              .fontColor(this.isDark ? '#A1A1AA' : '#52525B')
              .textAlign(TextAlign.Center)
          }
          .padding({ left: 24, right: 24 })
          Button('重新加载')
            .height(44)
            .padding({ left: 28, right: 28 })
            .borderRadius(22)
            .fontSize(15)
            .fontWeight(FontWeight.Medium)
            .fontColor('#FFFFFF')
            .backgroundColor('#EC4899')
            .onClick(() => {
              this.manualRetryLoad();
            })
        }
        .width('100%')
        .height('100%')
        .justifyContent(FlexAlign.Center)
        .alignItems(HorizontalAlign.Center)
        .backgroundColor(this.isDark ? '#0E0F12' : '#FFF6FA')
      }

      if (this.downloadBanner.length > 0) {
        Text(this.downloadBanner)
          .fontSize(13)
          .fontColor(this.isDark ? '#F4F4F5' : '#18181B')
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .padding({ left: 16, right: 16, top: 10, bottom: 10 })
          .borderRadius(20)
          .backgroundColor(this.isDark ? '#27272A' : '#FFFFFF')
          .border({ width: 1, color: this.isDark ? '#3F3F46' : '#FBCFE8' })
          .margin({ bottom: 28, left: 20, right: 20 })
          .onClick(() => {
            this.clearDownloadBannerTimer();
            this.downloadBanner = '';
          })
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor(this.isDark ? '#0E0F12' : '#FFF6FA')
    .expandSafeArea([SafeAreaType.SYSTEM, SafeAreaType.CUTOUT], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])
  }
}
