import { AbilityConstant, Configuration, ConfigurationConstant, UIAbility, Want } from '@kit.AbilityKit';
import { display, window } from '@kit.ArkUI';
import { webview } from '@kit.ArkWeb';
import { BusinessError } from '@kit.BasicServicesKit';
import { PocketHarmonyBridge } from '../bridge/PocketHarmonyBridge';

const POCKET_IS_DARK_KEY: string = 'pocketIsDark';

export default class EntryAbility extends UIAbility {
  private mainWin: window.Window | null = null;

  private resolveEffectiveIsDark(systemIsDark: boolean): boolean {
    const mode: string = PocketHarmonyBridge.getInstance().getTheme();
    if (mode === 'dark') {
      return true;
    }
    if (mode === 'light') {
      return false;
    }
    return systemIsDark;
  }

  private syncWindowChrome(win: window.Window, isDark: boolean): void {
    try {
      const bg: string = isDark ? '#0E0F12' : '#FFF6FA';
      win.setWindowBackgroundColor(bg);
      win.setWindowSystemBarProperties({
        statusBarContentColor: isDark ? '#F4F4F5' : '#111827',
        navigationBarContentColor: isDark ? '#F4F4F5' : '#111827',
      }).catch((_e: BusinessError) => {});
    } catch (_err) {
      // ignore window chrome setup errors
    }
  }

  private updateSafeArea(win: window.Window): void {
    try {
      const density: number = Math.max(1, display.getDefaultDisplaySync().densityPixels);
      const sysArea: window.AvoidArea = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_SYSTEM);
      const cutoutArea: window.AvoidArea = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_CUTOUT);
      const navArea: window.AvoidArea = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR);
      const cutoutTopPx: number = cutoutArea.topRect.height > 0
        ? cutoutArea.topRect.top + cutoutArea.topRect.height
        : 0;
      const topDip: number = Math.max(sysArea.topRect.height, cutoutTopPx) / density;
      // Cover both gesture navigation pill (TYPE_NAVIGATION_INDICATOR) and classic 3-button nav bar (TYPE_SYSTEM).
      const bottomPx: number = Math.max(navArea.bottomRect.height, sysArea.bottomRect.height);
      const bottomDip: number = bottomPx / density;
      PocketHarmonyBridge.getInstance().setSafeArea(topDip, bottomDip);
    } catch (_err) {
      // ignore display metric read errors
    }
  }

  private updateKeyboardArea(win: window.Window, area?: window.AvoidArea): void {
    try {
      const density: number = Math.max(1, display.getDefaultDisplaySync().densityPixels);
      const kbArea: window.AvoidArea = area ?? win.getWindowAvoidArea(window.AvoidAreaType.TYPE_KEYBOARD);
      const heightPx: number = Math.max(0, kbArea.bottomRect.height);
      const heightDip: number = heightPx / density;
      PocketHarmonyBridge.getInstance().setKeyboard(heightDip, heightPx > 0);
    } catch (_err) {
      // ignore keyboard avoid area read errors
    }
  }

  private forwardWantUrl(want: Want): void {
    if (want.uri && want.uri.length > 0) {
      PocketHarmonyBridge.getInstance().setPendingOpenUrl(want.uri);
    }
  }

  onCreate(want: Want, _launchParam: AbilityConstant.LaunchParam): void {
    try {
      // Pre-warm the ArkWeb engine as early as possible during cold launch to cut first-frame latency.
      webview.WebviewController.initializeWebEngine();
    } catch (_err) {
      // ignore web engine prewarm errors on older runtimes
    }
    const isDark: boolean = this.context.config.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
    AppStorage.setOrCreate<boolean>(POCKET_IS_DARK_KEY, isDark);
    const bridge: PocketHarmonyBridge = PocketHarmonyBridge.getInstance();
    bridge.init(this.context);
    this.forwardWantUrl(want);
  }

  onConfigurationUpdate(newConfig: Configuration): void {
    const sysDark: boolean = newConfig.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
    const isDark: boolean = this.resolveEffectiveIsDark(sysDark);
    AppStorage.setOrCreate<boolean>(POCKET_IS_DARK_KEY, isDark);
    if (this.mainWin) {
      this.syncWindowChrome(this.mainWin, isDark);
    }
  }

  onForeground(): void {
    // Re-sync theme chrome, safe area, and keyboard state when returning from background
    // in case system appearance or avoid-areas changed without firing onConfigurationUpdate.
    const sysDark: boolean = this.context.config.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
    const isDark: boolean = this.resolveEffectiveIsDark(sysDark);
    AppStorage.setOrCreate<boolean>(POCKET_IS_DARK_KEY, isDark);
    if (this.mainWin) {
      this.syncWindowChrome(this.mainWin, isDark);
      this.updateSafeArea(this.mainWin);
      this.updateKeyboardArea(this.mainWin);
    }
  }

  onNewWant(want: Want, _launchParam: AbilityConstant.LaunchParam): void {
    this.forwardWantUrl(want);
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    windowStage.loadContent('pages/Index', (err: BusinessError) => {
      if (err.code) {
        return;
      }
      try {
        const win: window.Window = windowStage.getMainWindowSync();
        this.mainWin = win;
        const sysDark: boolean = this.context.config.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
        const isDark: boolean = this.resolveEffectiveIsDark(sysDark);
        AppStorage.setOrCreate<boolean>(POCKET_IS_DARK_KEY, isDark);
        this.syncWindowChrome(win, isDark);
        PocketHarmonyBridge.getInstance().setThemeListener((mode: string) => {
          if (!this.mainWin) {
            return;
          }
          const currentSysDark: boolean = this.context.config.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
          const nextDark: boolean = mode === 'dark' ? true : (mode === 'light' ? false : currentSysDark);
          AppStorage.setOrCreate<boolean>(POCKET_IS_DARK_KEY, nextDark);
          this.syncWindowChrome(this.mainWin, nextDark);
        });
        win.setWindowLayoutFullScreen(true).catch((_e: BusinessError) => {});
        this.updateSafeArea(win);
        this.updateKeyboardArea(win);
        win.on('avoidAreaChange', (data: window.AvoidAreaOptions) => {
          if (!this.mainWin) {
            return;
          }
          if (data && data.type === window.AvoidAreaType.TYPE_KEYBOARD) {
            this.updateKeyboardArea(this.mainWin, data.area);
            return;
          }
          this.updateSafeArea(this.mainWin);
        });
      } catch (_e) {
        // ignore window setup failure
      }
    });
  }

  onWindowStageDestroy(): void {
    PocketHarmonyBridge.getInstance().setThemeListener(null);
    if (this.mainWin) {
      try {
        this.mainWin.off('avoidAreaChange');
      } catch (_e) {
        // ignore
      }
      this.mainWin = null;
    }
  }
}
