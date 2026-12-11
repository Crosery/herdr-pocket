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
  if (lower.endsWith('.svg')) {
    return { mime: 'image/svg+xml', isText: true };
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

const PROXY_SYNC_METHODS: Array<string> = [
  'platform',
  'deviceName',
  'appVersion',
  'getPref',
  'setPref',
  'deletePref',
  'notify',
  'openExternal',
  'getSafeArea',
  'consumePendingOpenUrl',
];

const PROXY_ASYNC_METHODS: Array<string> = ['requestMicrophone', 'requestCamera'];

@Entry
@Component
struct Index {
  @StorageProp('pocketIsDark') isDark: boolean = false;
  private controller: webview.WebviewController = new webview.WebviewController();
  private bridge: PocketHarmonyBridge = PocketHarmonyBridge.getInstance();
  private pageReady: boolean = false;
  private recoveryTimer: number = -1;
  private recoveryAttempts: number = 0;

  private clearRecoveryTimer(): void {
    if (this.recoveryTimer >= 0) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = -1;
    }
  }

  private onRenderProcessExited(): void {
    this.scheduleWebRecovery();
  }

  private scheduleWebRecovery(): void {
    this.pageReady = false;
    if (this.recoveryTimer >= 0 || this.recoveryAttempts >= 5) {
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

  private pushOpenUrl(url: string): void {
    if (!this.pageReady) {
      return;
    }
    try {
      const encoded: string = JSON.stringify(url);
      this.controller.runJavaScript(
        `(function(u){if(typeof window.__POCKET_OPEN_URL__==='function'){window.__POCKET_OPEN_URL__(u);}else{window.__POCKET_PENDING_OPEN_URL__=u;}})(${encoded})`
      );
    } catch (_err) {
      // ignore script bridge errors
    }
  }

  aboutToDisappear(): void {
    this.clearRecoveryTimer();
    this.bridge.setSafeAreaListener(null);
    this.bridge.setOpenUrlListener(null);
    try {
      this.controller.deleteJavaScriptRegister('PocketHarmony');
    } catch (_err) {
      // ignore
    }
  }

  onBackPress(): boolean {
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

  build() {
    Column() {
      Web({ src: `${LOCAL_ORIGIN}/index.html`, controller: this.controller })
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .fileAccess(true)
        .mediaPlayGestureAccess(false)
        .mixedMode(MixedMode.All)
        .darkMode(WebDarkMode.Auto)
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
          const corsHeader: Header = { headerKey: 'Access-Control-Allow-Origin', headerValue: '*' };
          const cacheHeader: Header = { headerKey: 'Cache-Control', headerValue: 'no-cache' };
          const headers: Array<Header> = [corsHeader, cacheHeader];

          if (relPath) {
            const payload: ArrayBuffer | null = this.bridge.readRawFile(relPath);
            if (payload) {
              const meta: MimeMeta = mimeForPath(relPath);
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
        })
        .onPageEnd(() => {
          this.pageReady = true;
          this.recoveryAttempts = 0;
          this.clearRecoveryTimer();
          this.bridge.setSafeAreaListener((top: number, bottom: number) => {
            this.pushSafeArea(top, bottom);
          });
          this.bridge.setOpenUrlListener((url: string) => {
            this.pushOpenUrl(url);
          });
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
    }
    .width('100%')
    .height('100%')
    .backgroundColor(this.isDark ? '#0E0F12' : '#FFF6FA')
    .expandSafeArea([SafeAreaType.SYSTEM, SafeAreaType.CUTOUT], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])
  }
}
