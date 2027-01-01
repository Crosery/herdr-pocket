import { abilityAccessCtrl, bundleManager, common, Permissions, Want } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { BusinessError, deviceInfo, pasteboard } from '@kit.BasicServicesKit';
import { notificationManager } from '@kit.NotificationKit';

const PREFS_NAME: string = 'herdr_pocket_prefs';
const POCKET_IS_DARK_KEY: string = 'pocketIsDark';

export class PocketHarmonyBridge {
  private static instance: PocketHarmonyBridge | null = null;
  private context: common.UIAbilityContext | null = null;
  private pref: preferences.Preferences | null = null;
  private versionName: string = '0.3.46-beta.35';
  private themeMode: string = 'system';
  private topDip: number = 0;
  private bottomDip: number = 0;
  private keyboardHeightDip: number = 0;
  private keyboardOpen: boolean = false;
  private pendingUrl: string = '';
  private safeAreaListener: ((top: number, bottom: number) => void) | null = null;
  private keyboardListener: ((heightDip: number, open: boolean) => void) | null = null;
  private urlListener: ((url: string) => void) | null = null;
  private themeListener: ((mode: string) => void) | null = null;

  static getInstance(): PocketHarmonyBridge {
    if (!PocketHarmonyBridge.instance) {
      PocketHarmonyBridge.instance = new PocketHarmonyBridge();
    }
    return PocketHarmonyBridge.instance;
  }

  init(ctx: common.UIAbilityContext): void {
    this.context = ctx;
    if (!this.pref) {
      try {
        const opts: preferences.Options = { name: PREFS_NAME };
        this.pref = preferences.getPreferencesSync(ctx, opts);
      } catch (_err) {
        this.pref = null;
      }
    }
    try {
      const syncInfo: bundleManager.BundleInfo = bundleManager.getBundleInfoForSelfSync(
        bundleManager.BundleFlag.GET_BUNDLE_INFO_DEFAULT,
      );
      if (syncInfo.versionName) {
        this.versionName = syncInfo.versionName;
      }
    } catch (_err) {
      // fall back to async bundle info lookup below
    }
    bundleManager
      .getBundleInfoForSelf(bundleManager.BundleFlag.GET_BUNDLE_INFO_DEFAULT)
      .then((info: bundleManager.BundleInfo) => {
        if (info.versionName) {
          this.versionName = info.versionName;
        }
      })
      .catch((_err: BusinessError) => {});
  }

  setSafeArea(topDip: number, bottomDip: number): void {
    this.topDip = Math.max(0, Math.round(topDip));
    this.bottomDip = Math.max(0, Math.round(bottomDip));
    if (this.safeAreaListener) {
      this.safeAreaListener(this.topDip, this.bottomDip);
    }
  }

  setSafeAreaListener(listener: ((top: number, bottom: number) => void) | null): void {
    this.safeAreaListener = listener;
    if (listener) {
      listener(this.topDip, this.bottomDip);
    }
  }

  setKeyboard(heightDip: number, open: boolean): void {
    const cleanHeight: number = Math.max(0, Math.round(heightDip));
    const isOpen: boolean = Boolean(open && cleanHeight > 0);
    this.keyboardHeightDip = isOpen ? cleanHeight : 0;
    this.keyboardOpen = isOpen;
    if (this.keyboardListener) {
      this.keyboardListener(this.keyboardHeightDip, this.keyboardOpen);
    }
  }

  setKeyboardListener(listener: ((heightDip: number, open: boolean) => void) | null): void {
    this.keyboardListener = listener;
    if (listener) {
      listener(this.keyboardHeightDip, this.keyboardOpen);
    }
  }

  getKeyboardHeight(): number {
    return this.keyboardOpen ? this.keyboardHeightDip : 0;
  }

  setPendingOpenUrl(url: string): void {
    const clean: string = url.trim();
    if (!clean) {
      return;
    }
    if (this.urlListener) {
      this.urlListener(clean);
    } else {
      this.pendingUrl = clean;
    }
  }

  // Buffer URL directly without invoking urlListener (safe inside JS push catch paths without detaching listener).
  bufferPendingOpenUrl(url: string): void {
    const clean: string = url.trim();
    if (!clean) {
      return;
    }
    this.pendingUrl = clean;
  }

  setOpenUrlListener(listener: ((url: string) => void) | null): void {
    this.urlListener = listener;
    if (listener && this.pendingUrl) {
      const url: string = this.takePendingOpenUrl();
      if (url) {
        listener(url);
      }
    }
  }

  setThemeListener(listener: ((mode: string) => void) | null): void {
    this.themeListener = listener;
    if (listener && this.themeMode !== 'system') {
      listener(this.themeMode);
    }
  }

  setTheme(mode: string): void {
    const clean: string = (mode || '').trim().toLowerCase();
    if (clean !== 'light' && clean !== 'dark' && clean !== 'system') {
      return;
    }
    this.themeMode = clean;
    if (clean === 'dark' || clean === 'light') {
      AppStorage.setOrCreate<boolean>(POCKET_IS_DARK_KEY, clean === 'dark');
    }
    if (this.themeListener) {
      this.themeListener(clean);
    }
  }

  getTheme(): string {
    return this.themeMode;
  }

  copyText(text: string): boolean {
    try {
      const data: pasteboard.PasteData = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, text ?? '');
      pasteboard.getSystemPasteboard().setDataSync(data);
      return true;
    } catch (_err) {
      return false;
    }
  }

  moveAppToBackground(): void {
    if (!this.context) {
      return;
    }
    try {
      this.context.moveAbilityToBackground().catch((_err: BusinessError) => {});
    } catch (_err) {
      // ignore if unsupported on older runtime
    }
  }

  takePendingOpenUrl(): string {
    const url: string = this.pendingUrl;
    this.pendingUrl = '';
    return url;
  }

  consumePendingOpenUrl(): string {
    return this.takePendingOpenUrl();
  }

  platform(): string {
    return 'openharmony';
  }

  deviceName(): string {
    if (deviceInfo.marketName && deviceInfo.marketName.length > 0) {
      return deviceInfo.marketName;
    }
    if (deviceInfo.productModel && deviceInfo.productModel.length > 0) {
      return deviceInfo.productModel;
    }
    return 'HarmonyOS Device';
  }

  appVersion(): string {
    return this.versionName;
  }

  getSafeArea(): string {
    return `{"top":${this.topDip},"bottom":${this.bottomDip}}`;
  }

  readRawFile(relPath: string): ArrayBuffer | null {
    if (!this.context || !relPath || relPath.includes('..')) {
      return null;
    }
    try {
      const raw: Uint8Array = this.context.resourceManager.getRawFileContentSync(relPath);
      return raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
    } catch (_err) {
      return null;
    }
  }

  resolveDownloadPath(suggestedName: string): string {
    const raw: string = (suggestedName || '').trim();
    const leaf: string = raw.split(/[\\/]/).pop() ?? '';
    const sanitized: string = leaf.replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]/g, '_').replace(/^\.+/, '');
    const fileName: string = sanitized.length > 0 ? sanitized.slice(0, 120) : `pocket-export-${Date.now()}`;
    const baseDir: string = this.context?.filesDir || '/data/storage/el2/base/haps/entry/files';
    return `${baseDir}/${fileName}`;
  }

  getPref(key: string): string {
    if (!this.pref || !key) {
      return '';
    }
    try {
      const value: preferences.ValueType = this.pref.getSync(key, '');
      return typeof value === 'string' ? value : String(value);
    } catch (_err) {
      return '';
    }
  }

  setPref(key: string, val: string): void {
    if (!this.pref || !key) {
      return;
    }
    try {
      this.pref.putSync(key, val);
      this.pref.flush().catch((_err: BusinessError) => {});
    } catch (_err) {
      // ignore storage write failure
    }
  }

  deletePref(key: string): void {
    if (!this.pref || !key) {
      return;
    }
    try {
      this.pref.deleteSync(key);
      this.pref.flush().catch((_err: BusinessError) => {});
    } catch (_err) {
      // ignore storage delete failure
    }
  }

  async requestNotificationPermission(): Promise<boolean> {
    try {
      const alreadyEnabled: boolean = await notificationManager.isNotificationEnabled();
      if (alreadyEnabled) {
        return true;
      }
      if (!this.context) {
        return false;
      }
      await notificationManager.requestEnableNotification(this.context);
      return await notificationManager.isNotificationEnabled();
    } catch (_err) {
      return false;
    }
  }

  async notify(title: string, body: string): Promise<string> {
    try {
      const granted: boolean = await this.requestNotificationPermission();
      if (!granted) {
        return JSON.stringify({
          ok: false,
          status: 'denied',
          permission: 'denied',
          detail: '系统未授予通知权限，请在系统设置中开启通知',
        });
      }
      const normalContent: notificationManager.NotificationBasicContent = {
        title: title,
        text: body,
      };
      const content: notificationManager.NotificationContent = {
        notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
        normal: normalContent,
      };
      const request: notificationManager.NotificationRequest = {
        id: Math.floor(Date.now() % 100000000),
        content: content,
      };
      await notificationManager.publish(request);
      return JSON.stringify({ ok: true, status: 'sent', permission: 'granted' });
    } catch (err) {
      const msg: string = (err as BusinessError)?.message || '通知发送失败';
      return JSON.stringify({ ok: false, status: 'error', permission: 'unknown', detail: msg });
    }
  }

  openExternal(url: string): void {
    const clean: string = url.trim();
    if (!this.context || (!clean.startsWith('https://') && !clean.startsWith('http://'))) {
      return;
    }
    const want: Want = {
      action: 'ohos.want.action.viewData',
      entities: ['entity.system.browsable'],
      uri: clean,
    };
    this.context.startAbility(want).catch((_err: BusinessError) => {});
  }

  async requestPermissions(permissions: Array<Permissions>): Promise<boolean> {
    if (!this.context || permissions.length === 0) {
      return false;
    }
    try {
      const atManager: abilityAccessCtrl.AtManager = abilityAccessCtrl.createAtManager();
      const result = await atManager.requestPermissionsFromUser(this.context, permissions);
      return result.authResults.length === permissions.length &&
        result.authResults.every((code: number) => code === 0);
    } catch (_err) {
      return false;
    }
  }

  async requestMicrophone(): Promise<boolean> {
    return this.requestPermissions(['ohos.permission.MICROPHONE']);
  }

  async requestCamera(): Promise<boolean> {
    return this.requestPermissions(['ohos.permission.CAMERA']);
  }
}
