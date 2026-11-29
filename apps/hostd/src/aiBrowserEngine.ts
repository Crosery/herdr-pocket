import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { format } from "node:util";
import type {
  BrowserCursorOverlay,
  BrowserNetworkBodyResult,
  BrowserNetworkEntry,
  BrowserSpaceOwnership,
  BrowserSpacePageSummary,
  BrowserSpaceSummary,
  PortalFramePayload,
  PortalInputAction,
  RpcMethods,
  RpcResult,
} from "@herdr-pocket/protocol";
import { stateDir } from "@herdr-pocket/update";
import { CdpBrowserPool, CdpSession, findChromiumBinary, type PopupTargetInfo } from "./portal/cdpBrowser.ts";

export interface AiBrowserEngineHooks {
  onSpaceChanged?: (space: BrowserSpaceSummary, session: CdpSession | null, agentKey?: string) => void;
  onSpaceClosed?: (spaceId: string) => void;
}

interface ManagedPage {
  label: string;
  pageId: string;
  portalKey: string;
  targetId: string;
  title: string;
  url: string;
  origin?: string;
  openedBy: "agent" | "user" | "popup";
  snapshotId?: string;
  lastSnapshotLines?: string[];
  snapshotSeq: number;
  documentGeneration: number;
  unsubNet?: () => void;
}

interface ManagedSpace {
  id: string;
  name: string;
  kind: "ai" | "user";
  ownership: BrowserSpaceOwnership;
  statusText?: string;
  handoffReason?: string;
  activePage: string;
  browserContextId?: string;
  agentKey?: string;
  ownerAgentId?: string;
  createKey?: string;
  profileId: string;
  profileLabel: string;
  revision: number;
  lastPreviewDataUrl?: string;
  lastPreviewAt?: number;
  portalId?: string;
  cursor?: BrowserCursorOverlay;
  headed?: boolean;
  createdAt: number;
  updatedAt: number;
  pages: ManagedPage[];
  nextPageNum: number;
}

interface SnapshotEvalResult {
  url: string;
  title: string;
  authGate: string | null;
  text: string;
  lines: string[];
  viewportW: number;
  viewportH: number;
}

interface AmbiguousCandidate {
  ref?: string;
  role: string;
  label: string;
  selectorHint?: string;
}

interface ElementLocateResult {
  found: boolean;
  ambiguous?: boolean;
  count?: number;
  candidates?: AmbiguousCandidate[];
  x?: number;
  y?: number;
  box?: { x: number; y: number; width: number; height: number };
  viewportW?: number;
  viewportH?: number;
  label?: string;
  tag?: string;
  handoff?: string;
  error?: string;
  url?: string;
  title?: string;
}

const STRICT_READ_ONLY_OPS = new Set<RpcMethods["browser.act"]["params"]["op"]>([
  "snapshot",
  "net_list",
  "net_body",
  "net_wait",
  "screenshot",
  "verify",
  "popout",
]);

function isReadOnlyBrowserAct(params: RpcMethods["browser.act"]["params"]): boolean {
  if (STRICT_READ_ONLY_OPS.has(params.op)) return true;
  if (params.op === "tabs" && (params.tabAction ?? "list") === "list") return true;
  if (params.op === "wait" && params.waitKind === "human") return true;
  return false;
}

function isRefTarget(target?: string): boolean {
  return Boolean(target && /^(@e?\d+|ref=\d+)$/i.test(target.trim()));
}

function extractOrigin(url?: string): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.origin;
    }
  } catch {
    // ignore non-http URLs (e.g. about:blank)
  }
  return undefined;
}

function makeEngineError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

function buildPageHelperBootstrap(): string {
  return `(function(){
    if (window.__hpCdpHelper && window.__hpCdpHelper.__v === 3) return window.__hpCdpHelper;
    var st = { refs: new Map(), next: 1 };

    function isVisible(el) {
      if (!el || !el.getBoundingClientRect) return false;
      var cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
      var r = el.getBoundingClientRect();
      return r.width >= 2 && r.height >= 2;
    }

    function inViewport(el) {
      var r = el.getBoundingClientRect();
      return r.bottom >= -20 && r.top <= (window.innerHeight + 80) && r.right >= -20 && r.left <= (window.innerWidth + 80);
    }

    function collectAllElements(root, selector, out) {
      out = out || [];
      if (!root || !root.querySelectorAll) return out;
      try {
        var matched = root.querySelectorAll(selector);
        for (var i = 0; i < matched.length; i++) out.push(matched[i]);
      } catch (_) {}
      var all = root.querySelectorAll('*');
      for (var j = 0; j < all.length; j++) {
        if (all[j].shadowRoot) collectAllElements(all[j].shadowRoot, selector, out);
      }
      return out;
    }

    function elemLabel(el) {
      if (!el) return '';
      var aria = el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt'));
      var txt = aria || el.innerText || el.textContent || el.value || '';
      return String(txt).replace(/\\s+/g, ' ').trim().slice(0, 84);
    }

    function elemRole(el) {
      var explicit = el.getAttribute && el.getAttribute('role');
      if (explicit) return explicit;
      var t = (el.tagName || '').toLowerCase();
      if (t === 'a') return 'link';
      if (t === 'button' || (t === 'input' && /^(button|submit|reset)$/i.test(el.type || ''))) return 'button';
      if (t === 'textarea' || (t === 'input' && !/^(hidden|checkbox|radio|button|submit|reset|file)$/i.test(el.type || ''))) {
        return (el.type || '').toLowerCase() === 'password' ? 'password' : 'textbox';
      }
      if (t === 'select') return 'combobox';
      if (t === 'input') return el.type || 'input';
      if (/^h[1-6]$/.test(t)) return 'heading';
      return t;
    }

    function findRefForEl(el) {
      var hit;
      st.refs.forEach(function(v, k) {
        if (!hit && v === el) hit = k;
      });
      return hit;
    }

    function detectAuthGate() {
      var pw = document.querySelector('input[type="password"]');
      if (pw && isVisible(pw)) return '检测到密码输入框，请由用户手动输入登录凭证';
      var otp = document.querySelector('input[autocomplete="one-time-code"],input[name*="otp" i],input[name*="2fa" i],input[id*="captcha" i],input[name*="captcha" i]');
      if (otp && isVisible(otp)) return '检测到验证码或二次验证输入框，请由用户手动完成';
      var iframes = document.querySelectorAll('iframe[src]');
      for (var i = 0; i < iframes.length; i++) {
        var src = (iframes[i].getAttribute('src') || '').toLowerCase();
        if ((src.indexOf('captcha') >= 0 || src.indexOf('turnstile') >= 0 || src.indexOf('recaptcha') >= 0 || src.indexOf('hcaptcha') >= 0 || src.indexOf('geetest') >= 0) && isVisible(iframes[i])) {
          return '检测到人机验证组件，请由用户手动完成';
        }
      }
      return null;
    }

    function isSensitive(el) {
      if (!el) return null;
      var tag = (el.tagName || '').toLowerCase();
      if (tag === 'input') {
        var tp = (el.getAttribute('type') || '').toLowerCase();
        var hint = ((el.getAttribute('name') || '') + ' ' + (el.getAttribute('autocomplete') || '') + ' ' + (el.getAttribute('id') || '') + ' ' + (el.getAttribute('placeholder') || '')).toLowerCase();
        if (tp === 'password') return '检测到密码框，禁止自动填写，请由用户手动登录';
        if (/(one-time-code|captcha|otp|2fa|totp|passcode)/.test(hint)) return '检测到验证码或二次验证字段，请由用户手动完成';
      }
      var lbl = elemLabel(el).toLowerCase();
      if (lbl.indexOf('verify you are human') >= 0 || lbl.indexOf('i am not a robot') >= 0) {
        return '检测到人机校验控件，请由用户手动完成';
      }
      return null;
    }

    function resolveRef(raw) {
      var t = String(raw || '').trim();
      if (/^@e?\\d+$/i.test(t)) {
        var num = t.replace(/^@e?/i, '');
        var el = st.refs.get('@e' + num) || st.refs.get('@' + num);
        return el && el.isConnected ? el : null;
      }
      if (/^ref=\\d+$/i.test(t)) {
        var n2 = t.slice(4);
        var el2 = st.refs.get('@e' + n2) || st.refs.get('@' + n2);
        return el2 && el2.isConnected ? el2 : null;
      }
      return undefined;
    }

    function resolveSelectorDetail(raw, strictAmbiguity) {
      if (!raw) return { el: document.activeElement || null };
      var t = String(raw).trim();
      var refHit = resolveRef(t);
      if (refHit !== undefined) return { el: refHit };

      // Support trailing >> nth=N
      var nth = null;
      var nthMatch = /\\s*>>\\s*nth=(-?\\d+)\\s*$/i.exec(t);
      if (nthMatch) {
        nth = parseInt(nthMatch[1], 10);
        t = t.slice(0, nthMatch.index).trim();
      }
      var pickList = function(list) {
        var vis = list.filter(isVisible);
        var pool = vis.length ? vis : list;
        if (!pool.length) return { el: null };
        if (nth !== null) {
          var idx = nth < 0 ? pool.length + nth : nth;
          return { el: pool[idx] || null };
        }
        if (strictAmbiguity && pool.length > 1) {
          var candidates = pool.slice(0, 6).map(function(el, i) {
            var refKey = findRefForEl(el);
            var item = { role: elemRole(el), label: elemLabel(el), selectorHint: t + ' >> nth=' + i };
            if (refKey) item.ref = refKey;
            return item;
          });
          return {
            el: null,
            ambiguous: true,
            count: pool.length,
            candidates: candidates,
            error: '定位到 ' + pool.length + ' 个匹配元素，存在歧义，请改用 @eN ref 或 >> nth=N 明确指定',
          };
        }
        return { el: pool[0] };
      };

      if (t.startsWith('xpath=')) {
        var xp = t.slice(6);
        try {
          var snap = document.evaluate(xp, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
          var xs = [];
          for (var i = 0; i < snap.snapshotLength; i++) xs.push(snap.snapshotItem(i));
          return pickList(xs);
        } catch (_) { return { el: null }; }
      }

      if (t.startsWith('loc=href:')) {
        var wantHref = t.slice(9).trim();
        var links = collectAllElements(document, 'a[href]');
        return pickList(links.filter(function(a){ return (a.getAttribute('href') || '').indexOf(wantHref) >= 0 || (a.href || '').indexOf(wantHref) >= 0; }));
      }

      if (t.startsWith('loc=role:')) {
        var rm = /^loc=role:([a-z0-9_-]+)(?:\\[name(\\*?=)(['"])(.*?)\\3\\])?$/i.exec(t);
        if (rm) {
          var wantRole = rm[1].toLowerCase();
          var op = rm[2] || '';
          var wantName = (rm[4] || '').trim();
          var nodes = collectAllElements(document, 'a[href],button,input,textarea,select,[role],[tabindex],h1,h2,h3,h4');
          var matched = nodes.filter(function(n){
            if (elemRole(n).toLowerCase() !== wantRole) return false;
            if (!wantName) return true;
            var l = elemLabel(n);
            return op === '*=' ? l.toLowerCase().indexOf(wantName.toLowerCase()) >= 0 : l.toLowerCase() === wantName.toLowerCase();
          });
          return pickList(matched);
        }
      }

      if (t.startsWith('text=')) {
        var rawText = t.slice(5).trim();
        var exact = (rawText.startsWith('"') && rawText.endsWith('"')) || (rawText.startsWith("'") && rawText.endsWith("'"));
        var want = exact ? rawText.slice(1, -1) : rawText.toLowerCase();
        var cands = collectAllElements(document, 'a,button,[role="button"],[role="tab"],[role="link"],[role="menuitem"],[role="option"],label,li,span,div');
        var exactHits = [];
        var subHits = [];
        for (var k = 0; k < cands.length; k++) {
          var c = cands[k];
          if (!isVisible(c)) continue;
          var txt = elemLabel(c);
          if (!txt) continue;
          if (exact) {
            if (txt === want) exactHits.push(c);
          } else {
            var low = txt.toLowerCase();
            if (low === want) exactHits.push(c);
            else if (low.indexOf(want) >= 0) subHits.push(c);
          }
        }
        // Prefer innermost clickable match when nested divs also contain the text
        var choose = function(arr) {
          if (!arr.length) return { el: null };
          var interactive = arr.filter(function(el){
            var tg = el.tagName.toLowerCase();
            return tg === 'a' || tg === 'button' || el.getAttribute('role') === 'button' || el.getAttribute('role') === 'tab' || el.getAttribute('role') === 'link';
          });
          var src = interactive.length ? interactive : arr;
          // Drop wrapper ancestors that strictly contain another matching candidate
          var leaves = src.filter(function(el) {
            if (typeof el.contains !== 'function') return true;
            for (var m = 0; m < src.length; m++) {
              if (src[m] !== el && el.contains(src[m])) return false;
            }
            return true;
          });
          if (leaves.length) src = leaves;
          // Prefer deepest element (smallest bounding box)
          src.sort(function(a, b){
            var ra = a.getBoundingClientRect();
            var rb = b.getBoundingClientRect();
            return (ra.width * ra.height) - (rb.width * rb.height);
          });
          return pickList(src);
        };
        if (exactHits.length) return choose(exactHits);
        if (subHits.length) return choose(subHits);
        return { el: null };
      }

      var cssStr = t.startsWith('loc=css:') ? t.slice(8) : t.startsWith('css=') ? t.slice(4) : t;
      var hasTextMatch = /^(.*):has-text\\((['"])(.*?)\\2\\)$/.exec(cssStr);
      if (hasTextMatch) {
        var baseSel = hasTextMatch[1].trim() || '*';
        var htWant = hasTextMatch[3].toLowerCase();
        var baseNodes = collectAllElements(document, baseSel);
        return pickList(baseNodes.filter(function(n){ return elemLabel(n).toLowerCase().indexOf(htWant) >= 0; }));
      }
      var textIsMatch = /^(.*):text-is\\((['"])(.*?)\\2\\)$/.exec(cssStr);
      if (textIsMatch) {
        var baseSel2 = textIsMatch[1].trim() || '*';
        var tiWant = textIsMatch[3];
        var baseNodes2 = collectAllElements(document, baseSel2);
        return pickList(baseNodes2.filter(function(n){ return elemLabel(n) === tiWant; }));
      }

      var cssHits = collectAllElements(document, cssStr);
      return pickList(cssHits);
    }

    function resolveSelector(raw) {
      return resolveSelectorDetail(raw, false).el || null;
    }

    function snapshot(opts) {
      opts = opts || {};
      var scope = opts.scope || 'viewport';
      var maxChars = Number(opts.maxChars || 16000);
      var rootEl = document;
      if (scope === 'subtree' && opts.root) {
        var foundRoot = resolveSelector(opts.root);
        if (foundRoot) rootEl = foundRoot;
      }
      st.refs.clear();
      st.next = 1;
      var sel = 'a[href],button,input:not([type="hidden"]),textarea,select,summary,[role="button"],[role="link"],[role="tab"],[role="checkbox"],[role="switch"],[role="menuitem"],[role="option"],[role="textbox"],[contenteditable="true"],h1,h2,h3';
      var nodes = collectAllElements(rootEl, sel);
      var lines = ['Title: ' + (document.title || '(untitled)'), 'URL: ' + location.href];
      var gate = detectAuthGate();
      if (gate) lines.push('Notice: [HANDOFF_RECOMMENDED] ' + gate);
      var belowFold = 0;
      var maxItems = scope === 'full_page' ? 240 : 140;
      for (var i = 0; i < nodes.length && st.next <= maxItems; i++) {
        var el = nodes[i];
        if (!isVisible(el)) continue;
        if (scope === 'viewport' && !inViewport(el)) {
          belowFold++;
          continue;
        }
        var tag = el.tagName.toLowerCase();
        var lbl = elemLabel(el);
        if (!lbl && tag !== 'input' && tag !== 'textarea' && tag !== 'select') continue;
        var key = '@e' + (st.next++);
        st.refs.set(key, el);
        var r = el.getBoundingClientRect();
        var extra = '';
        if (tag === 'input' && (el.type || '').toLowerCase() === 'password') extra = ' [password]';
        else if (typeof el.value === 'string' && el.value && tag !== 'button') extra = ' value=' + JSON.stringify(el.value.slice(0, 48));
        if (el.disabled) extra += ' [disabled]';
        if (el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-current')) extra += ' [active]';
        lines.push(key + ' [' + elemRole(el) + '] ' + JSON.stringify(lbl) + extra + ' [' + Math.round(r.left + r.width / 2) + ',' + Math.round(r.top + r.height / 2) + ']');
      }
      if (belowFold > 0) {
        lines.push('[more content below the viewport: ' + belowFold + ' nodes — scroll or use scope="full_page"]');
      }
      var text = lines.join('\\n');
      if (text.length > maxChars) text = text.slice(0, maxChars) + '\\n...(truncated)';
      return {
        url: location.href,
        title: document.title || '',
        authGate: gate,
        text: text,
        lines: lines,
        viewportW: window.innerWidth || 1280,
        viewportH: window.innerHeight || 820,
      };
    }

    function locateForAction(target, checkSensitive) {
      var res = resolveSelectorDetail(target, true);
      if (res.ambiguous) {
        return {
          found: false,
          ambiguous: true,
          count: res.count,
          candidates: res.candidates,
          error: res.error,
          url: location.href,
          title: document.title || '',
        };
      }
      var el = res.el;
      if (!el) return { found: false, error: '未找到目标元素：' + String(target || '') + '（请先运行 snapshot 刷新 @e ref）', url: location.href, title: document.title || '' };
      if (checkSensitive) {
        var gate = isSensitive(el);
        if (gate) return { found: true, handoff: gate, url: location.href, title: document.title || '' };
      }
      if (el.scrollIntoView) el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
      var r = el.getBoundingClientRect();
      return {
        found: true,
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2),
        box: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
        viewportW: window.innerWidth || 1280,
        viewportH: window.innerHeight || 820,
        label: elemLabel(el),
        tag: (el.tagName || '').toLowerCase(),
        url: location.href,
        title: document.title || '',
      };
    }

    function selectOption(target, val) {
      var res = resolveSelectorDetail(target, true);
      if (res.ambiguous) {
        return {
          ok: false,
          ambiguous: true,
          count: res.count,
          candidates: res.candidates,
          error: res.error,
          url: location.href,
          title: document.title || '',
        };
      }
      var el = res.el;
      if (!el || (el.tagName || '').toLowerCase() !== 'select') {
        return { ok: false, error: '未找到下拉选择框：' + String(target || '') };
      }
      var want = String(val ?? '');
      var opts = el.options || [];
      var matched = false;
      for (var i = 0; i < opts.length; i++) {
        if (opts[i].value === want || opts[i].text.trim() === want) {
          el.value = opts[i].value;
          matched = true;
          break;
        }
      }
      if (!matched && /^\\d+$/.test(want)) {
        var idx = parseInt(want, 10);
        if (opts[idx]) { el.selectedIndex = idx; matched = true; }
      }
      if (!matched) return { ok: false, error: '未找到匹配选项：' + want };
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, value: el.value, url: location.href, title: document.title || '' };
    }

    window.__hpCdpHelper = {
      __v: 3,
      snapshot: snapshot,
      locateForAction: locateForAction,
      selectOption: selectOption,
      detectAuthGate: detectAuthGate,
      resolveSelector: resolveSelector,
    };
    return window.__hpCdpHelper;
  })()`;
}

function diffSnapshotLines(prev: string[] | undefined, next: string[]): string {
  if (!prev || prev.length === 0) return next.join("\n");
  const prevSet = new Set(prev);
  const nextSet = new Set(next);
  const removed = prev.filter((l) => !nextSet.has(l)).slice(0, 60);
  const added = next.filter((l) => !prevSet.has(l)).slice(0, 120);
  const header = next.slice(0, 2);
  const out = [
    ...header,
    `--- diff (+${added.length} / -${removed.length}) ---`,
    ...removed.map((l) => `- ${l}`),
    ...added.map((l) => `+ ${l}`),
  ];
  return out.join("\n");
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

const MAX_PREVIEW_DATA_CHARS = 120_000;

export class AiBrowserEngine {
  readonly pool: CdpBrowserPool;
  private spaces = new Map<string, ManagedSpace>();
  private activeSpaceId: string | null = null;
  private nextSpaceSeq = 1;
  private hooks: AiBrowserEngineHooks;
  private popupWaiters = new Map<string, Array<(popup: { label: string; targetId: string; url: string }) => void>>();
  private recentPopupsBySpace = new Map<string, Array<{ label: string; targetId: string; url: string }>>();
  private pageWriteLocks = new Map<string, Promise<void>>();
  private creatingByKey = new Map<string, Promise<ManagedSpace>>();
  private unsubPopup: () => void;
  private unsubDestroyed: () => void;

  constructor(opts?: { pool?: CdpBrowserPool; profileRoot?: string; hooks?: AiBrowserEngineHooks }) {
    this.hooks = opts?.hooks ?? {};
    this.pool =
      opts?.pool ??
      new CdpBrowserPool(opts?.profileRoot ?? join(stateDir(), "ai-browser"), {
        preferHeadlessShell: true,
        persistentProfile: true,
      });
    this.unsubPopup = this.pool.onPopupCreated((info) => {
      void this.handlePopupTarget(info).catch(() => {});
    });
    this.unsubDestroyed = this.pool.onTargetDestroyed((targetId) => {
      this.handleTargetDestroyed(targetId);
    });
  }

  setHooks(hooks: AiBrowserEngineHooks): void {
    this.hooks = hooks;
  }

  private async withPageWriteLock<T>(spaceId: string, pageLabel: string, fn: () => Promise<T>): Promise<T> {
    const key = `${spaceId}:${pageLabel}`;
    const prev = this.pageWriteLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(
      () => current,
      () => current,
    );
    this.pageWriteLocks.set(key, tail);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.pageWriteLocks.get(key) === tail) {
        this.pageWriteLocks.delete(key);
      }
    }
  }

  private async withSpaceLocks<T>(spaceId: string, pageLabels: string[], fn: () => Promise<T>): Promise<T> {
    const prefix = `${spaceId}:`;
    const activeLabels: string[] = ["__tabs__", ...pageLabels];
    for (const k of this.pageWriteLocks.keys()) {
      if (k.startsWith(prefix)) activeLabels.push(k.slice(prefix.length));
    }
    const sorted = [...new Set(activeLabels)].sort();
    const acquire = (idx: number): Promise<T> => {
      if (idx >= sorted.length) return fn();
      return this.withPageWriteLock(spaceId, sorted[idx]!, () => acquire(idx + 1));
    };
    return acquire(0);
  }

  private async getOrCreateSpaceByKey(
    flightKey: string,
    findExisting: () => ManagedSpace | undefined,
    createNew: () => Promise<ManagedSpace>,
  ): Promise<{ sp: ManagedSpace; isNewSpace: boolean }> {
    const existing = findExisting();
    if (existing) return { sp: existing, isNewSpace: false };
    const inflight = this.creatingByKey.get(flightKey);
    if (inflight) {
      const sp = await inflight;
      return { sp, isNewSpace: false };
    }
    const pending = createNew().finally(() => {
      if (this.creatingByKey.get(flightKey) === pending) {
        this.creatingByKey.delete(flightKey);
      }
    });
    this.creatingByKey.set(flightKey, pending);
    const sp = await pending;
    return { sp, isNewSpace: true };
  }

  private observePageUrl(pg: ManagedPage, nextUrl?: string, nextTitle?: string): boolean {
    let changed = false;
    if (nextUrl && nextUrl !== pg.url) {
      pg.url = nextUrl;
      pg.origin = extractOrigin(nextUrl);
      pg.documentGeneration += 1;
      pg.snapshotId = undefined;
      changed = true;
    } else if (nextUrl && !pg.origin) {
      pg.origin = extractOrigin(nextUrl);
    }
    if (nextTitle) {
      pg.title = nextTitle;
    }
    return changed;
  }

  private bumpPageGeneration(pg: ManagedPage, nextUrl?: string, nextTitle?: string): void {
    pg.documentGeneration += 1;
    pg.snapshotId = undefined;
    if (nextUrl) {
      pg.url = nextUrl;
      pg.origin = extractOrigin(nextUrl);
    }
    if (nextTitle) {
      pg.title = nextTitle;
    }
  }

  private captureThumbnailAsync(sp: ManagedSpace, sess: CdpSession): void {
    const capture = async (): Promise<void> => {
      if (typeof sess.captureThumbnail === "function") {
        const thumb = await sess.captureThumbnail(560, 54, 3_000).catch(() => null);
        if (thumb && thumb.length <= MAX_PREVIEW_DATA_CHARS + 64) {
          sp.lastPreviewDataUrl = thumb;
          sp.lastPreviewAt = Date.now();
          return;
        }
      }
      if (typeof sess.captureOnce === "function") {
        const frame = await sess.captureOnce(false).catch(() => null);
        if (frame?.data && frame.data.length <= MAX_PREVIEW_DATA_CHARS) {
          sp.lastPreviewDataUrl = `data:${frame.mime || "image/jpeg"};base64,${frame.data}`;
          sp.lastPreviewAt = Date.now();
        }
      }
    };
    void capture();
  }

  private async allocateNewSpace(opts: {
    id?: string;
    name?: string;
    actor?: "agent" | "user";
    agentKey?: string;
    createKey?: string;
    profileMode?: "persistent" | "ephemeral";
    profileId?: string;
  }): Promise<ManagedSpace> {
    const isUser = opts.actor === "user";
    const isEphemeral = opts.profileMode === "ephemeral";
    const rawProfileId = opts.profileId?.trim() || "";
    if (!isEphemeral && rawProfileId && rawProfileId !== "default") {
      throw new Error(
        "当前仅支持 default 持久 Profile 或 profileMode=ephemeral 临时隔离，暂不支持未隔离的自定义持久 Profile",
      );
    }
    let browserContextId: string | undefined;
    if (isEphemeral) {
      if (typeof this.pool.createBrowserContext !== "function") {
        throw new Error("无法创建独立的临时隔离上下文（BrowserContext），已拒绝降级到持久 Profile");
      }
      try {
        browserContextId = await this.pool.createBrowserContext();
      } catch {
        throw new Error("无法创建独立的临时隔离上下文（BrowserContext），已拒绝降级到持久 Profile");
      }
      if (!browserContextId) {
        throw new Error("无法创建独立的临时隔离上下文（BrowserContext），已拒绝降级到持久 Profile");
      }
    }
    const id = opts.id?.trim() || `ai-${this.nextSpaceSeq++}`;
    const profileId = isEphemeral ? `ephemeral:${id}` : "default";
    const profileLabel = isEphemeral ? "临时隔离" : "Pocket 持久";
    const now = Date.now();
    const sp: ManagedSpace = {
      id,
      name:
        opts.name?.trim() ||
        (isUser ? `浏览空间 · ${id.replace(/^ai-/, "")}` : `AI 浏览 · ${id.replace(/^ai-/, "")}`),
      kind: isUser ? "user" : "ai",
      ownership: isUser ? "user" : "agentWorking",
      activePage: "p1",
      ...(browserContextId ? { browserContextId } : {}),
      ...(opts.agentKey ? { agentKey: opts.agentKey } : {}),
      ...(!isUser && opts.agentKey ? { ownerAgentId: opts.agentKey } : {}),
      ...(opts.createKey ? { createKey: opts.createKey } : {}),
      profileId,
      profileLabel,
      revision: 1,
      createdAt: now,
      updatedAt: now,
      pages: [],
      nextPageNum: 1,
    };
    this.spaces.set(sp.id, sp);
    this.activeSpaceId = sp.id;
    return sp;
  }

  private checkExpectedRevision(
    sp: ManagedSpace,
    pageLabel: string,
    expectedRevision?: number,
    pg?: ManagedPage,
    sess?: CdpSession,
  ): RpcResult<"browser.act"> | null {
    if (expectedRevision !== undefined && expectedRevision !== sp.revision) {
      return {
        ok: false,
        code: "REVISION_CONFLICT",
        spaceId: sp.id,
        page: pg?.label ?? pageLabel,
        portalId: sp.portalId,
        url: sess?.url ?? pg?.url,
        title: sess?.title ?? pg?.title,
        ownership: sp.ownership,
        revision: sp.revision,
        ...(pg ? { documentGeneration: pg.documentGeneration } : {}),
        note: `空间版本冲突（期望 revision=${expectedRevision}，当前 revision=${sp.revision}），请刷新状态后重试`,
      };
    }
    return null;
  }

  private checkLeaseConflict(
    sp: ManagedSpace,
    pageLabel: string,
    actor?: "agent" | "user",
    agentKey?: string,
    pg?: ManagedPage,
    sess?: CdpSession,
  ): RpcResult<"browser.act"> | null {
    if (actor === "user") return null;
    const reqAgent = agentKey?.trim() || undefined;
    if (
      sp.ownerAgentId &&
      (!reqAgent || reqAgent !== sp.ownerAgentId) &&
      (sp.ownership === "agentWorking" || sp.ownership === "agentHandoff")
    ) {
      return {
        ok: false,
        code: "SPACE_LEASE_CONFLICT",
        spaceId: sp.id,
        page: pg?.label ?? pageLabel,
        portalId: sp.portalId,
        url: sess?.url ?? pg?.url,
        title: sess?.title ?? pg?.title,
        ownership: sp.ownership,
        revision: sp.revision,
        ...(pg ? { documentGeneration: pg.documentGeneration } : {}),
        note: `浏览器空间 ${sp.id} 正由其他 Agent（${sp.ownerAgentId}）占用，请携带对应 agentKey 或改用 explicitCreate / 独立 createKey 创建专用空间`,
      };
    }
    return null;
  }

  private checkTakeoverFreeze(
    sp: ManagedSpace,
    pageLabel: string,
    actor?: "agent" | "user",
    pg?: ManagedPage,
    sess?: CdpSession,
  ): RpcResult<"browser.act"> | null {
    if (actor === "user") return null;
    if (sp.ownership !== "agentWorking") {
      return {
        ok: false,
        code: "TAKEN_OVER",
        spaceId: sp.id,
        page: pg?.label ?? pageLabel,
        portalId: sp.portalId,
        url: sess?.url ?? pg?.url,
        title: sess?.title ?? pg?.title,
        ownership: sp.ownership,
        revision: sp.revision,
        ...(pg ? { documentGeneration: pg.documentGeneration } : {}),
        ...(sp.handoffReason ? { handoffReason: sp.handoffReason } : {}),
        note:
          sp.ownership === "agentHandoff"
            ? "正在等待用户手动完成当前步骤，AI 已冻结写入操作，完成后请点击“已完成，交还 AI”"
            : "用户已接管该浏览空间，AI 已冻结自动操作",
      };
    }
    return null;
  }

  private checkStaleRef(
    sp: ManagedSpace,
    pg: ManagedPage,
    sess: CdpSession,
    params: RpcMethods["browser.act"]["params"],
  ): RpcResult<"browser.act"> | null {
    if (sess.url && sess.url !== pg.url) {
      this.observePageUrl(pg, sess.url, sess.title);
    }
    if (!params.snapshotId || !isRefTarget(params.target)) return null;
    const supplied = params.snapshotId.trim();
    const genMatch = /:g(\d+)$/.exec(supplied);
    const suppliedGen = genMatch ? Number(genMatch[1]) : null;
    const genMismatch = suppliedGen !== null && suppliedGen !== pg.documentGeneration;
    const idMismatch = pg.snapshotId !== supplied;
    if (genMismatch || idMismatch) {
      return {
        ok: false,
        code: "STALE_REF",
        spaceId: sp.id,
        page: pg.label,
        portalId: sp.portalId,
        url: sess.url,
        title: sess.title,
        ownership: sp.ownership,
        revision: sp.revision,
        documentGeneration: pg.documentGeneration,
        note: `快照代次已过期（传入 ${supplied}，当前 ${pg.snapshotId ?? `g${pg.documentGeneration}`}），请先重新 snapshot 再操作`,
      };
    }
    return null;
  }

  private async handlePopupTarget(info: PopupTargetInfo): Promise<void> {
    let ownerSpace: ManagedSpace | undefined;
    for (const sp of this.spaces.values()) {
      if (info.openerId && sp.pages.some((p) => p.targetId === info.openerId)) {
        ownerSpace = sp;
        break;
      }
      if (info.browserContextId && sp.browserContextId === info.browserContextId) {
        ownerSpace = sp;
        break;
      }
    }
    if (!ownerSpace) return;
    if (ownerSpace.pages.some((p) => p.targetId === info.targetId)) return;

    const label = `p${ownerSpace.nextPageNum++}`;
    const portalKey = `ai-${ownerSpace.id}-${label}`;
    try {
      const sess = await this.pool.attachExistingTarget(portalKey, info.targetId, info.url, ownerSpace.browserContextId);
      const pgUrl = sess.url || info.url || "about:blank";
      const pg: ManagedPage = {
        label,
        pageId: `${ownerSpace.id}:${label}:${info.targetId}`,
        portalKey,
        targetId: info.targetId,
        title: sess.title || info.title || info.url || "新标签页",
        url: pgUrl,
        origin: extractOrigin(pgUrl),
        openedBy: "popup",
        snapshotSeq: 0,
        documentGeneration: 1,
      };
      pg.unsubNet = sess.onNetworkChange(() => {
        ownerSpace!.updatedAt = Date.now();
        this.emitSpaceChanged(ownerSpace!);
      });
      ownerSpace.pages.push(pg);
      ownerSpace.activePage = label;
      ownerSpace.revision += 1;
      ownerSpace.updatedAt = Date.now();

      const popupMeta = { label, targetId: info.targetId, url: pg.url };
      const list = this.recentPopupsBySpace.get(ownerSpace.id) ?? [];
      list.push(popupMeta);
      this.recentPopupsBySpace.set(ownerSpace.id, list);

      const waiters = this.popupWaiters.get(ownerSpace.id);
      if (waiters?.length) {
        this.popupWaiters.delete(ownerSpace.id);
        for (const resolve of waiters) resolve(popupMeta);
      }
      this.emitSpaceChanged(ownerSpace);
    } catch {
      // popup closed before attach
    }
  }

  private handleTargetDestroyed(targetId: string): void {
    for (const sp of this.spaces.values()) {
      const idx = sp.pages.findIndex((p) => p.targetId === targetId);
      if (idx < 0) continue;
      const [removed] = sp.pages.splice(idx, 1);
      removed?.unsubNet?.();
      if (sp.activePage === removed?.label) {
        sp.activePage = sp.pages[sp.pages.length - 1]?.label ?? "p1";
      }
      sp.revision += 1;
      sp.updatedAt = Date.now();
      this.emitSpaceChanged(sp);
      break;
    }
  }

  private summarizeSpace(sp: ManagedSpace, includePreviews = false): BrowserSpaceSummary {
    let totalNet = 0;
    const pages: BrowserSpacePageSummary[] = sp.pages.map((p) => {
      const sess = this.pool.get(p.portalKey);
      if (sess?.url && sess.url !== p.url) {
        this.observePageUrl(p, sess.url, sess.title);
      }
      const netCount = sess?.getNetworkCount() ?? 0;
      totalNet += netCount;
      const url = sess?.url || p.url || "about:blank";
      const origin = p.origin ?? extractOrigin(url);
      return {
        label: p.label,
        pageId: p.pageId,
        title: sess?.title || p.title || url || "新标签页",
        url,
        ...(origin ? { origin } : {}),
        active: p.label === sp.activePage,
        targetId: p.targetId,
        portalId: sp.portalId,
        openedBy: p.openedBy,
        networkCount: netCount,
        canGoBack: sess?.canGoBack ?? false,
        canGoForward: sess?.canGoForward ?? false,
        ...(p.snapshotId ? { snapshotId: p.snapshotId } : {}),
        documentGeneration: p.documentGeneration,
      };
    });

    let previewDataUrl: string | undefined;
    if (includePreviews) {
      const activePg = sp.pages.find((p) => p.label === sp.activePage) ?? sp.pages[0];
      const activeSess = activePg ? this.pool.get(activePg.portalKey) : undefined;
      const latestFrame = activeSess?.getLatestFrame?.() ?? null;
      if (latestFrame?.data && latestFrame.data.length <= MAX_PREVIEW_DATA_CHARS) {
        previewDataUrl = `data:${latestFrame.mime || "image/jpeg"};base64,${latestFrame.data}`;
        sp.lastPreviewDataUrl = previewDataUrl;
      } else if (sp.lastPreviewDataUrl && sp.lastPreviewDataUrl.length <= MAX_PREVIEW_DATA_CHARS + 64) {
        previewDataUrl = sp.lastPreviewDataUrl;
      }
    }

    return {
      id: sp.id,
      name: sp.name,
      kind: sp.kind,
      ownership: sp.ownership,
      ...(sp.statusText ? { statusText: sp.statusText } : {}),
      ...(sp.handoffReason ? { handoffReason: sp.handoffReason } : {}),
      activePage: sp.activePage,
      ...(sp.portalId ? { portalId: sp.portalId } : {}),
      profileId: sp.profileId,
      profileLabel: sp.profileLabel,
      ...(sp.ownerAgentId ? { ownerAgentId: sp.ownerAgentId } : {}),
      revision: sp.revision,
      ...(previewDataUrl ? { previewDataUrl } : {}),
      networkCount: totalNet,
      ...(sp.cursor ? { cursor: sp.cursor } : {}),
      ...(sp.headed ? { headed: true } : {}),
      createdAt: sp.createdAt,
      updatedAt: sp.updatedAt,
      pages,
    };
  }

  private emitSpaceChanged(sp: ManagedSpace): void {
    const activePg = sp.pages.find((p) => p.label === sp.activePage) ?? sp.pages[0];
    const sess = activePg ? this.pool.get(activePg.portalKey) ?? null : null;
    this.hooks.onSpaceChanged?.(this.summarizeSpace(sp, false), sess, sp.agentKey);
  }

  setSpacePortalId(spaceId: string, portalId: string): void {
    const sp = this.spaces.get(spaceId);
    if (sp) sp.portalId = portalId;
  }

  getActiveSession(spaceId: string, pageLabel?: string): CdpSession | null {
    const sp = this.spaces.get(spaceId);
    if (!sp) return null;
    const label = pageLabel?.trim() || sp.activePage;
    const pg = sp.pages.find((p) => p.label === label) ?? sp.pages[0];
    return pg ? this.pool.get(pg.portalKey) ?? null : null;
  }

  async dispatchPortalInput(spaceId: string, input: PortalInputAction): Promise<{ url?: string; title?: string }> {
    const sess = this.getActiveSession(spaceId);
    if (!sess) throw new Error("浏览器页面未就绪");
    const sp = this.spaces.get(spaceId);
    // Do not mutate page viewport while an AI agent is actively executing actions/snapshots.
    if (input.type === "viewport" && sp?.ownership === "agentWorking") {
      return { url: sess.url, title: sess.title };
    }
    // High-frequency pointer/wheel/viewport events skip redundant space broadcasts; active clicks/keys
    // while the agent is working or waiting for handoff automatically transfer ownership to the user.
    let ownershipChanged = false;
    const isActiveHumanEdit =
      (input.type === "pointer" && (input.action === "down" || input.action === "click" || input.action === "dblclick")) ||
      input.type === "key" ||
      input.type === "text" ||
      input.type === "navigate";
    if (sp && isActiveHumanEdit && sp.ownership !== "user") {
      sp.ownership = "user";
      sp.statusText = "你已接管";
      sp.handoffReason = undefined;
      sp.revision += 1;
      ownershipChanged = true;
    }
    const prevUrl = sess.url;
    const prevTitle = sess.title;
    const res = await sess.dispatchInput(input);
    if (sp) {
      const pg = sp.pages.find((p) => p.label === sp.activePage);
      const navChanged = Boolean((res.url && res.url !== prevUrl) || (res.title && res.title !== prevTitle));
      if (pg && navChanged) {
        this.observePageUrl(pg, res.url, res.title);
      }
      if (ownershipChanged || navChanged) {
        sp.updatedAt = Date.now();
        this.emitSpaceChanged(sp);
      }
    }
    return res;
  }

  private previewScanCursor = 0;

  async getStatus(opts?: { includePreviews?: boolean }): Promise<RpcResult<"browser.status">> {
    const includePreviews = opts?.includePreviews === true;
    const info = await this.pool.resolveBinaryInfo();
    if (includePreviews) {
      const now = Date.now();
      const refreshTasks: Array<Promise<void>> = [];
      const list = [...this.spaces.values()];
      const count = list.length;
      const start = count > 0 ? this.previewScanCursor % count : 0;
      for (let step = 0; step < count; step += 1) {
        const sp = list[(start + step) % count]!;
        const activePg = sp.pages.find((p) => p.label === sp.activePage) ?? sp.pages[0];
        const activeSess = activePg ? this.pool.get(activePg.portalKey) : undefined;
        if (!activeSess || activeSess.closed) continue;
        const latestFrame = activeSess.getLatestFrame?.() ?? null;
        const hasFreshSmallFrame = Boolean(
          latestFrame?.data &&
            latestFrame.data.length <= MAX_PREVIEW_DATA_CHARS &&
            now - latestFrame.at < 12_000,
        );
        const hasFreshThumb = Boolean(
          sp.lastPreviewDataUrl && sp.lastPreviewAt && now - sp.lastPreviewAt < 12_000,
        );
        if (hasFreshSmallFrame || hasFreshThumb) continue;
        if (typeof activeSess.captureThumbnail === "function") {
          refreshTasks.push(
            activeSess
              .captureThumbnail(560, 54, 1_800)
              .then((thumb) => {
                if (thumb && thumb.length <= MAX_PREVIEW_DATA_CHARS + 64) {
                  sp.lastPreviewDataUrl = thumb;
                  sp.lastPreviewAt = Date.now();
                }
              })
              .catch(() => {}),
          );
        }
        if (refreshTasks.length >= 6) {
          this.previewScanCursor = (start + step + 1) % Math.max(1, count);
          break;
        }
      }
      if (refreshTasks.length) {
        await Promise.all(refreshTasks);
      }
    }
    const spaces = [...this.spaces.values()].map((sp) => this.summarizeSpace(sp, includePreviews));
    return {
      enabled: true,
      backend: info.bin || spaces.length > 0 ? "cdp" : "none",
      spaces,
      ...(this.activeSpaceId ? { activeSpaceId: this.activeSpaceId } : {}),
      ...(info.bin ? { chromePath: info.bin } : {}),
      resident: true,
      platform: process.platform,
    };
  }

  private resolveSpace(spaceId?: string): ManagedSpace {
    const raw = spaceId?.trim();
    if (raw) {
      const hit = this.spaces.get(raw) ?? [...this.spaces.values()].find((s) => s.name === raw);
      if (hit) return hit;
      throw makeEngineError("not_found", `浏览器空间 ${raw} 不存在`);
    }

    if (this.activeSpaceId && this.spaces.has(this.activeSpaceId)) {
      return this.spaces.get(this.activeSpaceId)!;
    }
    const first = this.spaces.values().next().value;
    if (first) return first;

    throw makeEngineError("not_found", "当前没有活动的 AI 浏览器空间，请先调用 open 打开网页。");
  }

  private async ensurePage(
    sp: ManagedSpace,
    reqPage?: string,
    url = "about:blank",
    openedBy: "agent" | "user" | "popup" = "agent",
  ): Promise<{ page: ManagedPage; sess: CdpSession; created: boolean }> {
    const label = reqPage?.trim() || sp.activePage || "p1";
    const existing = sp.pages.find((p) => p.label === label);
    if (existing) {
      const sess = this.pool.get(existing.portalKey);
      if (sess) {
        sp.activePage = existing.label;
        return { page: existing, sess, created: false };
      }
      existing.unsubNet?.();
      sp.pages = sp.pages.filter((p) => p.label !== label);
    }

    const portalKey = `ai-${sp.id}-${label}`;
    const opened = await this.pool.open(portalKey, url, {
      ...(sp.browserContextId ? { browserContextId: sp.browserContextId } : {}),
    });
    const sess = this.pool.get(portalKey);
    if (!sess) throw new Error("创建浏览器会话失败");
    const numMatch = /^p(\d+)$/.exec(label);
    if (numMatch) sp.nextPageNum = Math.max(sp.nextPageNum, Number(numMatch[1]) + 1);
    else sp.nextPageNum = Math.max(sp.nextPageNum, sp.pages.length + 2);

    const pgUrl = opened.url || url;
    const pg: ManagedPage = {
      label,
      pageId: `${sp.id}:${label}:${opened.targetId}`,
      portalKey,
      targetId: opened.targetId,
      title: opened.title || pgUrl,
      url: pgUrl,
      origin: extractOrigin(pgUrl),
      openedBy,
      snapshotSeq: 0,
      documentGeneration: 1,
    };
    pg.unsubNet = sess.onNetworkChange(() => {
      sp.updatedAt = Date.now();
      this.emitSpaceChanged(sp);
    });
    sp.pages.push(pg);
    sp.activePage = pg.label;
    return { page: pg, sess, created: true };
  }

  private takeRecentPopups(spaceId: string): Array<{ label: string; targetId: string; url: string }> | undefined {
    const list = this.recentPopupsBySpace.get(spaceId);
    if (!list?.length) return undefined;
    this.recentPopupsBySpace.delete(spaceId);
    return list;
  }

  waitForPopup(spaceId: string, timeoutMs = 10_000): Promise<{ label: string; targetId: string; url: string }> {
    const existing = this.recentPopupsBySpace.get(spaceId);
    if (existing?.length) {
      const first = existing.shift()!;
      if (!existing.length) this.recentPopupsBySpace.delete(spaceId);
      return Promise.resolve(first);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const arr = this.popupWaiters.get(spaceId);
        if (arr) {
          const remaining = arr.filter((fn) => fn !== onPopup);
          if (remaining.length > 0 && this.spaces.has(spaceId)) {
            this.popupWaiters.set(spaceId, remaining);
          } else {
            this.popupWaiters.delete(spaceId);
          }
        }
        reject(new Error(`等待新标签弹窗超时（${timeoutMs}ms）`));
      }, timeoutMs);
      timer.unref?.();
      const onPopup = (p: { label: string; targetId: string; url: string }) => {
        clearTimeout(timer);
        resolve(p);
      };
      const arr = this.popupWaiters.get(spaceId) ?? [];
      arr.push(onPopup);
      this.popupWaiters.set(spaceId, arr);
    });
  }

  async inspectNetwork(params: RpcMethods["browser.net"]["params"]): Promise<RpcResult<"browser.net">> {
    const sp = this.resolveSpace(params.spaceId);
    const label = params.page?.trim() || sp.activePage || "p1";
    const pg = sp.pages.find((p) => p.label === label) ?? sp.pages[0];
    const sess = pg ? this.pool.get(pg.portalKey) : undefined;
    if (!pg || !sess) throw new Error(`页面 ${sp.id}/${label} 未打开`);

    if (params.action === "clear") {
      sess.clearNetwork();
      return { spaceId: sp.id, page: pg.label, requests: [], total: 0 };
    }
    if (params.action === "body") {
      if (!params.requestId) throw new Error("需要提供 requestId");
      const body = await sess.getNetworkBody(params.requestId);
      return { spaceId: sp.id, page: pg.label, body };
    }
    const rawRequests = sess.listNetwork({
      filter: params.filter,
      resourceTypes: params.resourceTypes,
      limit: params.limit,
    });
    const shouldRedactCookies = Boolean(sp.profileLabel && sp.profileLabel.includes("登录态"));
    const redactHeaders = (hdrs?: Record<string, string>) => {
      if (!hdrs) return hdrs;
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(hdrs)) {
        out[k] = /^(?:cookie|set-cookie|authorization|proxy-authorization)$/i.test(k) ? "[redacted]" : v;
      }
      return out;
    };
    const requests = shouldRedactCookies
      ? rawRequests.map((r) => ({
          ...r,
          ...(r.requestHeaders ? { requestHeaders: redactHeaders(r.requestHeaders) } : {}),
          ...(r.responseHeaders ? { responseHeaders: redactHeaders(r.responseHeaders) } : {}),
        }))
      : rawRequests;
    return { spaceId: sp.id, page: pg.label, requests, total: sess.getNetworkCount() };
  }

  async act(params: RpcMethods["browser.act"]["params"]): Promise<RpcResult<"browser.act">> {
    const op = params.op;

    if (op === "doctor") {
      const info = await this.pool.resolveBinaryInfo();
      const guiBin = await findChromiumBinary(process.platform, process.env, { headedOnly: true });
      return {
        ok: Boolean(info.bin),
        spaceId: this.activeSpaceId ?? "none",
        page: "p1",
        ownership: "user",
        doctor: {
          platform: process.platform,
          chromeBinary: info.bin,
          isHeadlessShell: info.isHeadlessShell,
          headedBinary: guiBin,
          profileDir: info.profileDir,
          activeSpaces: this.spaces.size,
          capabilities: [
            "cdp",
            "network_capture",
            "response_body",
            "multi_step_script",
            "popup_adoption",
            "shadow_dom",
            "snapshot_diff",
            "stale_ref_guard",
            "real_keyboard_mouse",
            "screenshot_png",
            "cookie_import",
            "headed_popout",
          ],
        },
        note: info.bin ? `Chromium CDP 引擎就绪（${info.isHeadlessShell ? "无焦点 headless-shell" : "无头 Chromium"}）` : "未检测到 Chromium/Chrome/Edge",
      };
    }

    if (op === "open") {
      const url = params.url?.trim() || "about:blank";
      const isUserActor = params.actor === "user";
      const reqAgentKey = params.agentKey?.trim() || undefined;
      const createKey = params.createKey?.trim() || undefined;
      const reqSpaceId = params.spaceId?.trim() || undefined;

      let sp: ManagedSpace | undefined;
      let isNewSpace = false;

      const checkProfileMismatch = (target: ManagedSpace): RpcResult<"browser.act"> | null => {
        const wantMode = params.profileMode;
        const wantProfileId = params.profileId?.trim();
        const targetMode: "persistent" | "ephemeral" = target.browserContextId ? "ephemeral" : "persistent";
        if (wantMode && targetMode !== wantMode) {
          return {
            ok: false,
            code: "PROFILE_MISMATCH",
            spaceId: target.id,
            page: params.page?.trim() || target.activePage || "p1",
            portalId: target.portalId,
            ownership: target.ownership,
            revision: target.revision,
            profileId: target.profileId,
            profileLabel: target.profileLabel,
            note: `空间 ${target.id} 的隔离模式为 ${targetMode}，与请求的 ${wantMode} 不一致，已拒绝混用`,
          };
        }
        if (wantProfileId && target.profileId !== wantProfileId) {
          return {
            ok: false,
            code: "PROFILE_MISMATCH",
            spaceId: target.id,
            page: params.page?.trim() || target.activePage || "p1",
            portalId: target.portalId,
            ownership: target.ownership,
            revision: target.revision,
            profileId: target.profileId,
            profileLabel: target.profileLabel,
            note: `空间 ${target.id} 使用的 Profile 为 ${target.profileId}，与请求的 ${wantProfileId} 不一致，已拒绝混用`,
          };
        }
        return null;
      };

      if (createKey && !params.explicitCreate) {
        const flightKey = `create:${reqAgentKey ?? ""}\0${createKey}`;
        const createdOrFound = await this.getOrCreateSpaceByKey(
          flightKey,
          () =>
            [...this.spaces.values()].find(
              (s) =>
                s.createKey === createKey &&
                (reqAgentKey ? !s.ownerAgentId || s.ownerAgentId === reqAgentKey : !s.ownerAgentId),
            ),
          () =>
            this.allocateNewSpace({
              name: params.label?.trim() || "",
              actor: params.actor,
              agentKey: reqAgentKey,
              createKey,
              profileMode: params.profileMode,
              profileId: params.profileId,
            }),
        );
        sp = createdOrFound.sp;
        isNewSpace = createdOrFound.isNewSpace;
        if (!isNewSpace) {
          const mismatch = checkProfileMismatch(sp);
          if (mismatch) return mismatch;
        }
      } else if (reqSpaceId) {
        if (params.explicitCreate) {
          sp = await this.allocateNewSpace({
            name: params.label?.trim() || "",
            actor: params.actor,
            agentKey: reqAgentKey,
            profileMode: params.profileMode,
            profileId: params.profileId,
          });
          isNewSpace = true;
        } else {
          const createdOrFound = await this.getOrCreateSpaceByKey(
            `space:${reqSpaceId}`,
            () => this.spaces.get(reqSpaceId) ?? [...this.spaces.values()].find((s) => s.name === reqSpaceId),
            () =>
              this.allocateNewSpace({
                id: reqSpaceId,
                name: params.label?.trim() || reqSpaceId,
                actor: params.actor,
                agentKey: reqAgentKey,
                profileMode: params.profileMode,
                profileId: params.profileId,
              }),
          );
          sp = createdOrFound.sp;
          isNewSpace = createdOrFound.isNewSpace;
          if (!isNewSpace) {
            const mismatch = checkProfileMismatch(sp);
            if (mismatch) return mismatch;
          }
        }
      } else if (params.explicitCreate) {
        sp = await this.allocateNewSpace({
          name: params.label?.trim() || "",
          actor: params.actor,
          agentKey: reqAgentKey,
          profileMode: params.profileMode,
          profileId: params.profileId,
        });
        isNewSpace = true;
      } else {
        const candidate =
          (this.activeSpaceId ? this.spaces.get(this.activeSpaceId) : undefined) ??
          this.spaces.values().next().value;
        // Never silently reuse a persistent/mismatched space when caller asked for ephemeral or a different profile.
        const candidateMode: "persistent" | "ephemeral" = candidate?.browserContextId ? "ephemeral" : "persistent";
        const canReuseCandidate =
          candidate !== undefined &&
          params.profileMode !== "ephemeral" &&
          (!params.profileMode || candidateMode === params.profileMode) &&
          (!params.profileId?.trim() || candidate.profileId === params.profileId.trim());
        if (canReuseCandidate) {
          sp = candidate;
        } else {
          sp = await this.allocateNewSpace({
            name: params.label?.trim() || "",
            actor: params.actor,
            agentKey: reqAgentKey,
            profileMode: params.profileMode,
            profileId: params.profileId,
          });
          isNewSpace = true;
        }
      }

      const targetLabel = params.page?.trim() || sp.activePage || "p1";

      if (!isNewSpace) {
        const revErr = this.checkExpectedRevision(sp, targetLabel, params.expectedRevision);
        if (revErr) return revErr;
        const leaseErr = this.checkLeaseConflict(sp, targetLabel, params.actor, reqAgentKey);
        if (leaseErr) return leaseErr;
        const freezeErr = this.checkTakeoverFreeze(sp, targetLabel, params.actor);
        if (freezeErr) return freezeErr;
      }

      const spaceRef = sp;
      try {
        return await this.withPageWriteLock(spaceRef.id, targetLabel, async () => {
          if (!isNewSpace) {
            if (!this.spaces.has(spaceRef.id)) {
              throw makeEngineError("not_found", `浏览器空间 ${spaceRef.id} 不存在`);
            }
            const revErr = this.checkExpectedRevision(spaceRef, targetLabel, params.expectedRevision);
            if (revErr) return revErr;
            const leaseErr = this.checkLeaseConflict(spaceRef, targetLabel, params.actor, reqAgentKey);
            if (leaseErr) return leaseErr;
            const freezeErr = this.checkTakeoverFreeze(spaceRef, targetLabel, params.actor);
            if (freezeErr) return freezeErr;
          }

          const { page: pg, sess, created } = await this.ensurePage(
            spaceRef,
            params.page,
            url,
            isUserActor ? "user" : "agent",
          );
          if (!created && pg.url !== url && url !== "about:blank") {
            const nav = await sess.navigateTo(url, params.timeoutMs ?? 15_000);
            this.bumpPageGeneration(pg, nav.url, nav.title || nav.url);
          } else {
            await sess.refreshNavState();
            if (created) {
              pg.url = sess.url || pg.url;
              pg.origin = extractOrigin(pg.url);
              pg.title = sess.title || pg.title || pg.url;
            } else {
              this.observePageUrl(pg, sess.url, sess.title);
            }
          }

          if (!isNewSpace) {
            if (!isUserActor) {
              spaceRef.ownership = "agentWorking";
              spaceRef.handoffReason = undefined;
              if (reqAgentKey && !spaceRef.ownerAgentId) spaceRef.ownerAgentId = reqAgentKey;
              if (reqAgentKey && !spaceRef.agentKey) spaceRef.agentKey = reqAgentKey;
            }
            if (created) {
              spaceRef.revision += 1;
            }
          }

          spaceRef.statusText = params.label || `已打开 ${pg.title || pg.url}`;
          spaceRef.updatedAt = Date.now();
          this.activeSpaceId = spaceRef.id;
          this.captureThumbnailAsync(spaceRef, sess);
          this.emitSpaceChanged(spaceRef);
          return {
            ok: true,
            spaceId: spaceRef.id,
            page: pg.label,
            targetId: pg.targetId,
            portalId: spaceRef.portalId,
            url: pg.url,
            title: pg.title,
            ownership: spaceRef.ownership,
            revision: spaceRef.revision,
            documentGeneration: pg.documentGeneration,
            profileId: spaceRef.profileId,
            profileLabel: spaceRef.profileLabel,
          };
        });
      } catch (err) {
        if (isNewSpace && spaceRef.pages.length === 0) {
          if (spaceRef.browserContextId) void this.pool.disposeBrowserContext(spaceRef.browserContextId);
          this.spaces.delete(spaceRef.id);
          this.recentPopupsBySpace.delete(spaceRef.id);
          this.popupWaiters.delete(spaceRef.id);
          if (this.activeSpaceId === spaceRef.id) {
            this.activeSpaceId = this.spaces.keys().next().value ?? null;
          }
        }
        throw err;
      }
    }

    const sp = this.resolveSpace(params.spaceId);
    const label = params.page?.trim() || sp.activePage || "p1";
    const isUserActor = params.actor === "user";
    const reqAgentKey = params.agentKey?.trim() || undefined;

    const initialRevErr = this.checkExpectedRevision(sp, label, params.expectedRevision);
    if (initialRevErr) return initialRevErr;

    if (op === "finish") {
      if (!isUserActor) {
        const leaseErr = this.checkLeaseConflict(sp, label, params.actor, reqAgentKey);
        if (leaseErr) return leaseErr;
        if (sp.ownership !== "agentWorking") {
          return {
            ok: false,
            code: "TAKEN_OVER",
            spaceId: sp.id,
            page: label,
            portalId: sp.portalId,
            ownership: sp.ownership,
            revision: sp.revision,
            ...(sp.handoffReason ? { handoffReason: sp.handoffReason } : {}),
            note: "用户正在操作该空间，AI 不能在接管或交接期间关闭页面",
          };
        }
      }

      return this.withSpaceLocks(
        sp.id,
        sp.pages.map((p) => p.label),
        async () => {
          if (!this.spaces.has(sp.id)) {
            throw makeEngineError("not_found", `浏览器空间 ${sp.id} 不存在`);
          }
          const revErr = this.checkExpectedRevision(sp, label, params.expectedRevision);
          if (revErr) return revErr;
          if (!isUserActor) {
            const leaseErr = this.checkLeaseConflict(sp, label, params.actor, reqAgentKey);
            if (leaseErr) return leaseErr;
            if (sp.ownership !== "agentWorking") {
              return {
                ok: false,
                code: "TAKEN_OVER",
                spaceId: sp.id,
                page: label,
                portalId: sp.portalId,
                ownership: sp.ownership,
                revision: sp.revision,
                ...(sp.handoffReason ? { handoffReason: sp.handoffReason } : {}),
                note: "用户正在操作该空间，AI 不能在接管或交接期间关闭页面",
              };
            }
          }

          if (isUserActor) {
            for (const pg of sp.pages) {
              pg.unsubNet?.();
              this.pool.close(pg.portalKey);
            }
            sp.pages = [];
            sp.lastPreviewDataUrl = undefined;
            sp.revision += 1;
            if (sp.browserContextId) void this.pool.disposeBrowserContext(sp.browserContextId);
            this.spaces.delete(sp.id);
            this.recentPopupsBySpace.delete(sp.id);
            this.popupWaiters.delete(sp.id);
            if (this.activeSpaceId === sp.id) this.activeSpaceId = this.spaces.keys().next().value ?? null;
            this.hooks.onSpaceClosed?.(sp.id);
            return {
              ok: true,
              spaceId: sp.id,
              page: label,
              ownership: "user",
              revision: sp.revision,
              note: "已关闭浏览器空间",
            };
          }

          const keep = new Set(params.keep ?? []);
          for (const pg of sp.pages) {
            if (pg.openedBy !== "user" && !keep.has(pg.label)) {
              pg.unsubNet?.();
              this.pool.close(pg.portalKey);
            }
          }
          sp.pages = sp.pages.filter((p) => p.openedBy === "user" || keep.has(p.label));
          if (sp.pages.length === 0) {
            sp.lastPreviewDataUrl = undefined;
            sp.revision += 1;
            if (sp.browserContextId) void this.pool.disposeBrowserContext(sp.browserContextId);
            this.spaces.delete(sp.id);
            this.recentPopupsBySpace.delete(sp.id);
            this.popupWaiters.delete(sp.id);
            if (this.activeSpaceId === sp.id) this.activeSpaceId = this.spaces.keys().next().value ?? null;
            this.hooks.onSpaceClosed?.(sp.id);
          } else {
            sp.ownership = "user";
            sp.ownerAgentId = undefined;
            sp.statusText = undefined;
            sp.handoffReason = undefined;
            sp.cursor = undefined;
            sp.revision += 1;
            if (!sp.pages.some((p) => p.label === sp.activePage)) {
              sp.activePage = sp.pages[0]!.label;
            }
            sp.updatedAt = Date.now();
            this.emitSpaceChanged(sp);
          }
          return {
            ok: true,
            spaceId: sp.id,
            page: sp.pages.length ? sp.activePage : label,
            ownership: "user",
            revision: sp.revision,
            note: "已结束本次 AI 浏览任务空间",
          };
        },
      );
    }

    if (op === "handoff") {
      const leaseErr = this.checkLeaseConflict(sp, label, params.actor, reqAgentKey);
      if (leaseErr) return leaseErr;
      if (!isUserActor && sp.ownership === "user") {
        const freezeErr = this.checkTakeoverFreeze(sp, label, params.actor);
        if (freezeErr) return freezeErr;
      }
      sp.ownership = "agentHandoff";
      sp.handoffReason = params.reason || "需要用户手动完成当前操作";
      sp.statusText = "等待你的操作";
      sp.revision += 1;
      sp.updatedAt = Date.now();
      this.emitSpaceChanged(sp);
      const curPg = sp.pages.find((p) => p.label === sp.activePage);
      return {
        ok: true,
        spaceId: sp.id,
        page: curPg?.label ?? label,
        portalId: sp.portalId,
        url: curPg?.url,
        title: curPg?.title,
        ownership: sp.ownership,
        revision: sp.revision,
        ...(curPg ? { documentGeneration: curPg.documentGeneration } : {}),
        handoffReason: sp.handoffReason,
        note: sp.handoffReason,
      };
    }

    if (op === "takeover") {
      if (!isUserActor) {
        const leaseErr = this.checkLeaseConflict(sp, label, params.actor, reqAgentKey);
        if (leaseErr) return leaseErr;
      }
      sp.ownership = "user";
      sp.handoffReason = undefined;
      sp.statusText = "已由你接管";
      sp.cursor = undefined;
      sp.revision += 1;
      sp.updatedAt = Date.now();
      this.emitSpaceChanged(sp);
      return {
        ok: true,
        spaceId: sp.id,
        page: label,
        portalId: sp.portalId,
        ownership: "user",
        revision: sp.revision,
        note: "已切换到用户手动接管模式",
      };
    }

    if (op === "resume") {
      const leaseErr = this.checkLeaseConflict(sp, label, params.actor, reqAgentKey);
      if (leaseErr) return leaseErr;
      if ((sp.ownership === "user" || sp.ownership === "agentHandoff") && !isUserActor) {
        return {
          ok: false,
          code: "TAKEN_OVER",
          spaceId: sp.id,
          page: label,
          portalId: sp.portalId,
          ownership: sp.ownership,
          revision: sp.revision,
          ...(sp.handoffReason ? { handoffReason: sp.handoffReason } : {}),
          note: "当前空间由用户接管或等待人工协助，仅可由用户主动交还控制权",
        };
      }
      sp.ownership = "agentWorking";
      sp.handoffReason = undefined;
      if (reqAgentKey && (!sp.ownerAgentId || !isUserActor)) {
        sp.ownerAgentId = reqAgentKey;
      }
      if (reqAgentKey && !sp.agentKey) sp.agentKey = reqAgentKey;
      sp.statusText = params.label || "已交还 AI 继续";
      sp.revision += 1;
      sp.updatedAt = Date.now();
      this.emitSpaceChanged(sp);
      return {
        ok: true,
        spaceId: sp.id,
        page: label,
        portalId: sp.portalId,
        ownership: "agentWorking",
        revision: sp.revision,
        note: "AI 已恢复操作权",
      };
    }

    if (op === "tabs") {
      const action = params.tabAction ?? "list";
      if (action === "list") {
        return {
          ok: true,
          spaceId: sp.id,
          page: sp.activePage,
          portalId: sp.portalId,
          ownership: sp.ownership,
          revision: sp.revision,
          tabs: this.summarizeSpace(sp).pages,
        };
      }

      if (!isUserActor) {
        const leaseErr = this.checkLeaseConflict(sp, label, params.actor, reqAgentKey);
        if (leaseErr) return leaseErr;
        const freezeErr = this.checkTakeoverFreeze(sp, label, params.actor);
        if (freezeErr) return freezeErr;
      }

      if (action === "close") {
        const want = params.page?.trim() || params.target?.trim() || sp.activePage;
        const preHit = sp.pages.find((p) => p.label === want || p.targetId === want);
        const closeLockLabel = preHit?.label ?? (want || sp.activePage || "p1");
        return this.withPageWriteLock(sp.id, closeLockLabel, async () => {
          if (!this.spaces.has(sp.id)) {
            throw makeEngineError("not_found", `浏览器空间 ${sp.id} 不存在`);
          }
          const revErr = this.checkExpectedRevision(sp, closeLockLabel, params.expectedRevision);
          if (revErr) return revErr;
          if (!isUserActor) {
            const leaseErr = this.checkLeaseConflict(sp, closeLockLabel, params.actor, reqAgentKey);
            if (leaseErr) return leaseErr;
            const freezeErr = this.checkTakeoverFreeze(sp, closeLockLabel, params.actor);
            if (freezeErr) return freezeErr;
          }
          const hit = sp.pages.find((p) => p.label === want || p.targetId === want);
          if (hit) {
            hit.unsubNet?.();
            this.pool.close(hit.portalKey);
            sp.pages = sp.pages.filter((p) => p !== hit);
            if (sp.activePage === hit.label) {
              sp.activePage = sp.pages[sp.pages.length - 1]?.label ?? "p1";
            }
            sp.revision += 1;
            sp.updatedAt = Date.now();
            this.emitSpaceChanged(sp);
          }
          return {
            ok: true,
            spaceId: sp.id,
            page: sp.activePage,
            portalId: sp.portalId,
            ownership: sp.ownership,
            revision: sp.revision,
            tabs: this.summarizeSpace(sp).pages,
          };
        });
      }

      return this.withPageWriteLock(sp.id, "__tabs__", async () => {
        if (!this.spaces.has(sp.id)) {
          throw makeEngineError("not_found", `浏览器空间 ${sp.id} 不存在`);
        }
        const revErr = this.checkExpectedRevision(sp, label, params.expectedRevision);
        if (revErr) return revErr;
        if (!isUserActor) {
          const leaseErr = this.checkLeaseConflict(sp, label, params.actor, reqAgentKey);
          if (leaseErr) return leaseErr;
          const freezeErr = this.checkTakeoverFreeze(sp, label, params.actor);
          if (freezeErr) return freezeErr;
        }

        if (action === "open") {
          const nextLabel = params.page?.trim() || `p${sp.nextPageNum++}`;
          const targetUrl = params.url?.trim() || "about:blank";
          const { page: npg, sess } = await this.ensurePage(
            sp,
            nextLabel,
            targetUrl,
            isUserActor ? "user" : "agent",
          );
          sp.revision += 1;
          sp.updatedAt = Date.now();
          this.captureThumbnailAsync(sp, sess);
          this.emitSpaceChanged(sp);
          return {
            ok: true,
            spaceId: sp.id,
            page: npg.label,
            targetId: npg.targetId,
            portalId: sp.portalId,
            url: npg.url,
            title: npg.title,
            ownership: sp.ownership,
            revision: sp.revision,
            documentGeneration: npg.documentGeneration,
            tabs: this.summarizeSpace(sp).pages,
          };
        }
        if (action === "switch") {
          const want = params.page?.trim() || params.target?.trim();
          const hit = sp.pages.find((p) => p.label === want || p.targetId === want);
          if (!hit) throw makeEngineError("not_found", `未找到页签：${want ?? ""}`);
          sp.activePage = hit.label;
          sp.revision += 1;
          sp.updatedAt = Date.now();
          const sess = this.pool.get(hit.portalKey);
          if (sess) this.captureThumbnailAsync(sp, sess);
          this.emitSpaceChanged(sp);
          return {
            ok: true,
            spaceId: sp.id,
            page: hit.label,
            targetId: hit.targetId,
            portalId: sp.portalId,
            url: sess?.url ?? hit.url,
            title: sess?.title ?? hit.title,
            ownership: sp.ownership,
            revision: sp.revision,
            documentGeneration: hit.documentGeneration,
            tabs: this.summarizeSpace(sp).pages,
          };
        }
        return {
          ok: true,
          spaceId: sp.id,
          page: sp.activePage,
          portalId: sp.portalId,
          ownership: sp.ownership,
          revision: sp.revision,
          tabs: this.summarizeSpace(sp).pages,
        };
      });
    }

    const pg = sp.pages.find((p) => p.label === label) ?? sp.pages[0];
    const sess = pg ? this.pool.get(pg.portalKey) : undefined;
    if (!pg || !sess) {
      throw makeEngineError("not_found", `页面 ${sp.id}/${label} 尚未打开，请先执行 open`);
    }

    const isReadOnly = isReadOnlyBrowserAct(params);

    if (!isReadOnly) {
      const leaseErr = this.checkLeaseConflict(sp, pg.label, params.actor, reqAgentKey, pg, sess);
      if (leaseErr) return leaseErr;
      const freezeErr = this.checkTakeoverFreeze(sp, pg.label, params.actor, pg, sess);
      if (freezeErr) return freezeErr;
    }

    const runPageOp = async (curPg: ManagedPage, curSess: CdpSession): Promise<RpcResult<"browser.act">> => {
      if (op === "popout") {
        const pop = await this.pool.popoutUrl(curSess.url);
        sp.headed = pop.launched;
        this.emitSpaceChanged(sp);
        return {
          ok: pop.launched,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          note: pop.note,
        };
      }

      if (op === "import_cookies") {
        if (!isUserActor) {
          throw makeEngineError("forbidden", "仅用户操作允许导入浏览器登录态 Cookie");
        }
        const { applied, rejected } = await curSess.setCookies(params.cookies ?? []);
        const srcLabel = params.sourceLabel?.trim();
        if (srcLabel && applied > 0) {
          sp.profileLabel = srcLabel.includes("登录态") ? srcLabel : `${srcLabel} 登录态`;
          sp.revision += 1;
          sp.updatedAt = Date.now();
          this.emitSpaceChanged(sp);
        }
        return {
          ok: true,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          profileId: sp.profileId,
          profileLabel: sp.profileLabel,
          documentGeneration: curPg.documentGeneration,
          applied,
          rejected,
          note: rejected > 0 ? `已导入 ${applied} 条 Cookie（跳过 ${rejected} 条无效项）` : `已导入 ${applied} 条 Cookie`,
        } as RpcResult<"browser.act"> & { applied: number; rejected: number };
      }

      if (op === "navigate") {
        const targetUrl = params.url?.trim();
        if (!targetUrl) throw new Error("navigate 需要提供 url");
        const nav = await curSess.navigateTo(targetUrl, params.timeoutMs ?? 15_000);
        this.bumpPageGeneration(curPg, nav.url, nav.title || nav.url);
        sp.statusText = params.label || `导航到 ${curPg.title || curPg.url}`;
        sp.updatedAt = Date.now();
        this.captureThumbnailAsync(sp, curSess);
        this.emitSpaceChanged(sp);
        return {
          ok: true,
          spaceId: sp.id,
          page: curPg.label,
          targetId: curPg.targetId,
          portalId: sp.portalId,
          url: curPg.url,
          title: curPg.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
        };
      }

      if (op === "reload") {
        const nav = await curSess.reload(params.timeoutMs ?? 15_000);
        this.bumpPageGeneration(curPg, nav.url, nav.title || nav.url);
        sp.updatedAt = Date.now();
        this.captureThumbnailAsync(sp, curSess);
        this.emitSpaceChanged(sp);
        return {
          ok: true,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curPg.url,
          title: curPg.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
        };
      }

      if (op === "back" || op === "forward") {
        const nav = await curSess.goBackOrForward(op);
        this.bumpPageGeneration(curPg, nav.url, nav.title || nav.url);
        sp.updatedAt = Date.now();
        this.captureThumbnailAsync(sp, curSess);
        this.emitSpaceChanged(sp);
        return {
          ok: true,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curPg.url,
          title: curPg.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
        };
      }

      if (op === "net_list" || op === "net_clear" || op === "net_body") {
        const action = op === "net_clear" ? "clear" : op === "net_body" ? "body" : "list";
        const netRes = await this.inspectNetwork({
          spaceId: sp.id,
          page: curPg.label,
          action,
          requestId: params.requestId,
          filter: params.filter,
          resourceTypes: params.resourceTypes,
          limit: params.limit,
        });
        return {
          ok: true,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          requests: netRes.requests,
          networkBody: netRes.body,
        };
      }

      if (op === "net_wait") {
        const filter = params.filter?.trim() || params.url?.trim() || params.target?.trim() || "";
        if (!filter) throw new Error("net_wait 需要提供 URL 匹配词或通配符");
        const waited = await curSess.waitForResponse(filter, {
          includeBuffered: params.includeBuffered !== false,
          status: params.expect?.status,
          timeoutMs: params.timeoutMs ?? 12_000,
          includeBody: params.includeBody !== false,
        });
        return {
          ok: true,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          response: {
            ok: (waited.entry.status ?? 0) >= 200 && (waited.entry.status ?? 0) < 400,
            status: waited.entry.status ?? 0,
            statusText: waited.entry.statusText ?? "",
            url: waited.entry.url,
            headers: waited.entry.responseHeaders ?? {},
            body: waited.body?.body ?? "",
            fromCache: waited.entry.fromCache,
            requestId: waited.entry.requestId,
            ...(waited.body?.json !== undefined ? { json: waited.body.json } : {}),
          },
          networkBody: waited.body,
        };
      }

      if (op === "dialog") {
        await curSess.handleDialog(params.accept !== false, params.promptText);
        return {
          ok: true,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
        };
      }

      if (op === "upload") {
        if (!params.target || !params.files?.length) throw new Error("upload 需要 target 和 files 绝对路径");
        const staleErr = this.checkStaleRef(sp, curPg, curSess, params);
        if (staleErr) return staleErr;
        await curSess.setFileInputFiles(params.target, params.files);
        return {
          ok: true,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
        };
      }

      if (op === "screenshot") {
        const b64 = await curSess.capturePng({ fullPage: params.fullPage });
        let savedPath: string | undefined;
        if (params.path) {
          if (!isAbsolute(params.path)) throw new Error("screenshot path 必须是绝对路径");
          mkdirSync(dirname(params.path), { recursive: true });
          writeFileSync(params.path, Buffer.from(b64, "base64"));
          savedPath = params.path;
        }
        return {
          ok: true,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          ...(savedPath ? { screenshotPath: savedPath } : { screenshotBase64: b64 }),
        };
      }

      if (op === "eval") {
        const expr = params.expression?.trim() || params.value?.trim();
        if (!expr) throw new Error("eval 需要提供 expression");
        const val = await curSess.evalJson(expr, params.timeoutMs ?? 15_000);
        await curSess.refreshNavState();
        this.observePageUrl(curPg, curSess.url, curSess.title);
        return {
          ok: true,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          value: val,
        };
      }

      if (op === "fetch") {
        const targetUrl = params.url?.trim();
        if (!targetUrl) throw new Error("fetch 需要提供 url");
        const fetchArgs = JSON.stringify({
          url: targetUrl,
          method: params.method || "GET",
          headers: params.headers || {},
          body: params.body,
        });
        const res = await curSess.evalJson<{
          ok: boolean;
          status: number;
          statusText: string;
          url: string;
          headers: Record<string, string>;
          body: string;
        }>(
          `(async function(cfg){
            var r = await fetch(cfg.url, { method: cfg.method, headers: cfg.headers, body: cfg.body, credentials: 'include' });
            var hdrs = {};
            r.headers.forEach(function(v, k){ hdrs[k] = v; });
            var txt = await r.text();
            return { ok: r.ok, status: r.status, statusText: r.statusText, url: r.url, headers: hdrs, body: txt.slice(0, 262144) };
          })(${fetchArgs})`,
          params.timeoutMs ?? 15_000,
        );
        let json: unknown = undefined;
        const trimmed = (res?.body ?? "").trim();
        if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
          try {
            json = JSON.parse(trimmed);
          } catch {
            // plain text
          }
        }
        return {
          ok: Boolean(res?.ok),
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          response: { ...res, ...(json !== undefined ? { json } : {}) },
        };
      }

      if (op === "cdp") {
        if (!params.cdpMethod?.trim()) throw new Error("cdp 需要提供 cdpMethod");
        const val = await curSess.rawCdp(params.cdpMethod.trim(), params.cdpParams ?? {}, params.timeoutMs ?? 15_000);
        curPg.snapshotId = undefined;
        return {
          ok: true,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          value: val,
        };
      }

      if (op === "snapshot") {
        const snapOpts = JSON.stringify({
          scope: params.scope || "viewport",
          root: params.root,
          maxChars: params.maxChars || 16_000,
        });
        const res = await curSess.evalJson<SnapshotEvalResult>(`(${buildPageHelperBootstrap()}).snapshot(${snapOpts})`);
        const observedUrl = res.url || curSess.url;
        this.observePageUrl(curPg, observedUrl, res.title || curSess.title);
        const sid = `s${++curPg.snapshotSeq}:g${curPg.documentGeneration}`;
        const diffText = params.diff ? diffSnapshotLines(curPg.lastSnapshotLines, res.lines) : res.text;
        curPg.snapshotId = sid;
        curPg.lastSnapshotLines = res.lines;
        sp.updatedAt = Date.now();
        this.emitSpaceChanged(sp);
        return {
          ok: true,
          spaceId: sp.id,
          page: curPg.label,
          targetId: curPg.targetId,
          portalId: sp.portalId,
          url: curPg.url,
          title: curPg.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          snapshotId: sid,
          snapshot: diffText,
          ...(curSess.getDialog() ? { dialog: curSess.getDialog()! } : {}),
        };
      }

      if (op === "wait") {
        const kind = params.waitKind ?? (params.filter ? "response" : params.url ? "url" : params.target ? "selector" : params.expression ? "function" : "timeout");
        const timeoutMs = Math.max(100, Math.min(60_000, params.timeoutMs ?? 10_000));
        if (kind === "timeout") {
          await delay(Math.min(timeoutMs, 15_000));
        } else if (kind === "load") {
          await curSess.waitForLoadSignal(timeoutMs);
          await curSess.refreshNavState();
        } else if (kind === "response") {
          const filter = params.filter || params.url || params.target || "";
          return this.act({ ...params, op: "net_wait", filter, timeoutMs });
        } else if (kind === "url") {
          const want = params.url || params.filter || params.target || "";
          const deadline = Date.now() + timeoutMs;
          let matched = false;
          while (Date.now() < deadline) {
            await curSess.refreshNavState();
            if (curSess.url.toLowerCase().includes(want.toLowerCase())) {
              matched = true;
              break;
            }
            await delay(150);
          }
          if (!matched) throw new Error(`等待 URL 包含 "${want}" 超时（当前：${curSess.url}）`);
        } else if (kind === "selector") {
          const sel = params.target || "";
          const deadline = Date.now() + timeoutMs;
          let matched = false;
          while (Date.now() < deadline) {
            const hit = await curSess.evalJson<boolean>(
              `(function(){ var r = (${buildPageHelperBootstrap()}).locateForAction(${JSON.stringify(sel)}, false); return Boolean(r.found || r.ambiguous); })()`,
            );
            if (hit) {
              matched = true;
              break;
            }
            await delay(180);
          }
          if (!matched) throw new Error(`等待元素 "${sel}" 超时`);
        } else if (kind === "function") {
          const expr = params.expression || params.value || "false";
          const deadline = Date.now() + timeoutMs;
          let matched = false;
          while (Date.now() < deadline) {
            const ok = await curSess.evalJson<unknown>(expr).catch(() => false);
            if (ok) {
              matched = true;
              break;
            }
            await delay(200);
          }
          if (!matched) throw new Error("等待页面条件函数成立超时");
        } else if (kind === "human") {
          const deadline = Date.now() + timeoutMs;
          let resolved = false;
          while (Date.now() < deadline) {
            const gate = await curSess.evalJson<string | null>(`(${buildPageHelperBootstrap()}).detectAuthGate()`).catch(() => null);
            const selOk = params.target
              ? await curSess
                  .evalJson<boolean>(
                    `(function(){ var r = (${buildPageHelperBootstrap()}).locateForAction(${JSON.stringify(params.target)}, false); return Boolean(r.found || r.ambiguous); })()`,
                  )
                  .catch(() => false)
              : true;
            if (!gate && selOk && sp.ownership === "agentWorking") {
              resolved = true;
              break;
            }
            await delay(400);
          }
          return {
            ok: resolved,
            spaceId: sp.id,
            page: curPg.label,
            portalId: sp.portalId,
            url: curSess.url,
            title: curSess.title,
            ownership: sp.ownership,
            revision: sp.revision,
            documentGeneration: curPg.documentGeneration,
            note: resolved ? "用户已完成操作" : "等待用户操作超时",
          };
        }
        await curSess.refreshNavState();
        this.observePageUrl(curPg, curSess.url, curSess.title);
        return {
          ok: true,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
        };
      }

      if (op === "verify") {
        const exp = params.expect ?? {};
        await curSess.refreshNavState();
        const pageState = await curSess.evalJson<{ url: string; title: string; bodyText: string; selectorFound: boolean }>(
          `(function(){
            var h = ${buildPageHelperBootstrap()};
            var selRes = ${exp.selector ? `h.locateForAction(${JSON.stringify(exp.selector)}, false)` : "{ found: true }"};
            return {
              url: location.href,
              title: document.title || '',
              bodyText: (document.body && document.body.innerText || '').slice(0, 32000),
              selectorFound: Boolean(selRes.found || selRes.ambiguous)
            };
          })()`,
        );
        this.observePageUrl(curPg, pageState.url, pageState.title);
        const failures: string[] = [];
        if (exp.urlIncludes && !pageState.url.toLowerCase().includes(exp.urlIncludes.toLowerCase())) {
          failures.push(`URL 未包含 "${exp.urlIncludes}"（实际：${pageState.url}）`);
        }
        if (exp.titleIncludes && !pageState.title.toLowerCase().includes(exp.titleIncludes.toLowerCase())) {
          failures.push(`标题未包含 "${exp.titleIncludes}"（实际：${pageState.title}）`);
        }
        if (exp.selector && !pageState.selectorFound) {
          failures.push(`未找到元素 "${exp.selector}"`);
        }
        if (exp.textIncludes && !pageState.bodyText.toLowerCase().includes(exp.textIncludes.toLowerCase())) {
          failures.push(`页面正文未包含 "${exp.textIncludes}"`);
        }
        if (exp.notTextIncludes && pageState.bodyText.toLowerCase().includes(exp.notTextIncludes.toLowerCase())) {
          failures.push(`页面正文仍包含 "${exp.notTextIncludes}"`);
        }
        if (exp.responseUrl) {
          const hit = curSess.listNetwork({ filter: exp.responseUrl, limit: 20 }).find((r) => (exp.status === undefined ? true : r.status === exp.status));
          if (!hit) failures.push(`未捕获到匹配的接口响应 "${exp.responseUrl}"`);
        }
        const satisfied = failures.length === 0;
        return {
          ok: satisfied,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: pageState.url,
          title: pageState.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          verified: {
            satisfied,
            reason: satisfied ? "所有预期条件已满足" : failures.join("；"),
            actual: { url: pageState.url, title: pageState.title },
          },
        };
      }

      // Stale-ref & document-generation guard when caller supplies snapshotId on a ref target
      const staleErr = this.checkStaleRef(sp, curPg, curSess, params);
      if (staleErr) return staleErr;

      // Clear stale recent popups right before action so we only return popups spawned by THIS action
      this.recentPopupsBySpace.delete(sp.id);

      const recordCursor = (x: number, y: number, viewportW: number, viewportH: number, actionLabel: string, box?: { x: number; y: number; width: number; height: number }) => {
        const overlay: BrowserCursorOverlay = { x, y, viewportW, viewportH, ...(box ? { box } : {}), label: actionLabel, op, at: Date.now() };
        sp.cursor = overlay;
        sp.statusText = actionLabel;
        curSess.setCursorOverlay(overlay);
        this.emitSpaceChanged(sp);
      };

      if (op === "scroll") {
        const dx = Number(params.deltaX ?? 0) || 0;
        const dy = Number(params.deltaY ?? 480) || 480;
        const beforeY = await curSess.evalJson<number>("window.scrollY || document.documentElement.scrollTop || 0").catch(() => 0);
        const cx = Math.round(curSess.viewportW / 2);
        const cy = Math.round(curSess.viewportH / 2);
        recordCursor(cx, cy, curSess.viewportW, curSess.viewportH, params.label || (dy >= 0 ? "向下滚动页面" : "向上滚动页面"));
        await curSess.wheelAt(cx, cy, dx, dy);
        await delay(180);
        const afterY = await curSess.evalJson<number>("window.scrollY || document.documentElement.scrollTop || 0").catch(() => beforeY);
        void curSess.captureOnce(true).catch(() => {});
        return {
          ok: true,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          cursor: sp.cursor,
          value: { beforeY, afterY, moved: Math.abs(afterY - beforeY) > 1 },
        };
      }

      if (op === "drag") {
        if (params.x !== undefined && params.y !== undefined && params.toX !== undefined && params.toY !== undefined) {
          recordCursor(params.toX, params.toY, curSess.viewportW, curSess.viewportH, params.label || "拖拽元素");
          await curSess.dragPoints(params.x, params.y, params.toX, params.toY);
        } else {
          throw new Error("drag 需要提供 x, y, toX, toY 坐标");
        }
        await delay(150);
        void curSess.captureOnce(true).catch(() => {});
        return {
          ok: true,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          cursor: sp.cursor,
        };
      }

      if (op === "select") {
        const res = await curSess.evalJson<{
          ok: boolean;
          ambiguous?: boolean;
          count?: number;
          candidates?: AmbiguousCandidate[];
          value?: string;
          error?: string;
          url?: string;
          title?: string;
        }>(
          `(${buildPageHelperBootstrap()}).selectOption(${JSON.stringify(params.target ?? "")}, ${JSON.stringify(params.value ?? "")})`,
        );
        if (res?.ambiguous) {
          return {
            ok: false,
            code: "AMBIGUOUS_TARGET",
            ambiguousCandidates: res.candidates,
            spaceId: sp.id,
            page: curPg.label,
            portalId: sp.portalId,
            url: res.url ?? curSess.url,
            title: res.title ?? curSess.title,
            ownership: sp.ownership,
            revision: sp.revision,
            documentGeneration: curPg.documentGeneration,
            note: res.error,
          };
        }
        if (!res?.ok) throw new Error(res?.error || "选择选项失败");
        void curSess.captureOnce(true).catch(() => {});
        return {
          ok: true,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: res.url ?? curSess.url,
          title: res.title ?? curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          value: res.value,
        };
      }

      if (op === "press" && !params.target) {
        const key = params.key || "Enter";
        sp.statusText = params.label || `按键 ${key}`;
        this.emitSpaceChanged(sp);
        await curSess.pressKey(key);
        await delay(280);
        await curSess.refreshNavState();
        this.observePageUrl(curPg, curSess.url, curSess.title);
        void curSess.captureOnce(true).catch(() => {});
        const popups = this.takeRecentPopups(sp.id);
        this.emitSpaceChanged(sp);
        return {
          ok: true,
          spaceId: sp.id,
          page: popups?.[0]?.label ?? curPg.label,
          portalId: sp.portalId,
          url: curPg.url,
          title: curPg.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          ...(popups ? { popups } : {}),
          ...(curSess.getDialog() ? { dialog: curSess.getDialog()! } : {}),
        };
      }

      // Coordinate click/hover shortcut when x & y provided without target
      if ((op === "click" || op === "dblclick" || op === "hover") && !params.target && params.x !== undefined && params.y !== undefined) {
        const actionLabel = params.label || `${op} (${params.x}, ${params.y})`;
        recordCursor(params.x, params.y, curSess.viewportW, curSess.viewportH, actionLabel);
        if (op === "hover") await curSess.hoverPoint(params.x, params.y);
        else await curSess.clickPoint(params.x, params.y, { clickCount: op === "dblclick" ? 2 : 1 });
        await delay(200);
        await curSess.refreshNavState();
        this.observePageUrl(curPg, curSess.url, curSess.title);
        void curSess.captureOnce(true).catch(() => {});
        const popups = this.takeRecentPopups(sp.id);
        return {
          ok: true,
          spaceId: sp.id,
          page: popups?.[0]?.label ?? curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          cursor: sp.cursor,
          ...(popups ? { popups } : {}),
          ...(curSess.getDialog() ? { dialog: curSess.getDialog()! } : {}),
        };
      }

      // Element-targeted real CDP interactions: click, dblclick, hover, fill, type, press
      const checkSens = op === "click" || op === "fill" || op === "type";
      const loc = await curSess.evalJson<ElementLocateResult>(
        `(${buildPageHelperBootstrap()}).locateForAction(${JSON.stringify(params.target ?? "")}, ${checkSens})`,
      );
      if (loc?.ambiguous) {
        return {
          ok: false,
          code: "AMBIGUOUS_TARGET",
          ambiguousCandidates: loc.candidates,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: loc.url ?? curSess.url,
          title: loc.title ?? curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          note: loc.error,
        };
      }
      if (loc?.handoff) {
        sp.ownership = "agentHandoff";
        sp.handoffReason = loc.handoff;
        sp.statusText = "需要你协助完成验证/登录";
        sp.revision += 1;
        sp.updatedAt = Date.now();
        this.emitSpaceChanged(sp);
        return {
          ok: false,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: loc.url ?? curSess.url,
          title: loc.title ?? curSess.title,
          ownership: "agentHandoff",
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          handoffReason: loc.handoff,
          note: loc.handoff,
        };
      }
      if (!loc?.found || loc.x === undefined || loc.y === undefined) {
        throw new Error(loc?.error || `未找到目标元素：${params.target ?? ""}`);
      }

      const actionLabel =
        params.label ||
        (op === "fill" || op === "type"
          ? `输入 ${loc.label || params.target || ""}`.trim()
          : op === "press"
            ? `按键 ${params.key || "Enter"}`
            : `${op === "hover" ? "悬停" : op === "dblclick" ? "双击" : "点击"} ${loc.label || params.target || ""}`.trim());
      recordCursor(loc.x, loc.y, loc.viewportW ?? curSess.viewportW, loc.viewportH ?? curSess.viewportH, actionLabel, loc.box);

      if (op === "hover") {
        await curSess.hoverPoint(loc.x, loc.y);
      } else if (op === "click" || op === "dblclick") {
        await curSess.clickPoint(loc.x, loc.y, { clickCount: op === "dblclick" ? 2 : 1 });
        await delay(240);
      } else if (op === "fill" || op === "type") {
        await curSess.clickPoint(loc.x, loc.y, { clickCount: 1 });
        if (op === "fill") {
          await curSess.pressKey("ControlOrMeta+a");
          await curSess.pressKey("Backspace");
        }
        if (params.value) {
          await curSess.insertText(params.value);
        }
        await delay(100);
      } else if (op === "press") {
        await curSess.clickPoint(loc.x, loc.y, { clickCount: 1 });
        await curSess.pressKey(params.key || "Enter");
        await delay(280);
      }

      await curSess.refreshNavState();
      this.observePageUrl(curPg, curSess.url, curSess.title);
      curPg.snapshotId = undefined;
      sp.updatedAt = Date.now();
      this.captureThumbnailAsync(sp, curSess);
      const popups = this.takeRecentPopups(sp.id);
      this.emitSpaceChanged(sp);
      return {
        ok: true,
        spaceId: sp.id,
        page: popups?.[0]?.label ?? curPg.label,
        targetId: curPg.targetId,
        portalId: sp.portalId,
        url: curPg.url,
        title: curPg.title,
        ownership: sp.ownership,
        revision: sp.revision,
        documentGeneration: curPg.documentGeneration,
        cursor: sp.cursor,
        ...(popups ? { popups } : {}),
        ...(curSess.getDialog() ? { dialog: curSess.getDialog()! } : {}),
      };
    };

    if (isReadOnly) {
      return runPageOp(pg, sess);
    }

    return this.withPageWriteLock(sp.id, pg.label, async () => {
      if (!this.spaces.has(sp.id)) {
        throw makeEngineError("not_found", `浏览器空间 ${sp.id} 不存在`);
      }
      const curPg = sp.pages.find((p) => p.label === pg.label);
      const curSess = curPg ? this.pool.get(curPg.portalKey) : undefined;
      if (!curPg || !curSess) {
        throw makeEngineError("not_found", `页面 ${sp.id}/${pg.label} 尚未打开，请先执行 open`);
      }
      const revErr = this.checkExpectedRevision(sp, curPg.label, params.expectedRevision, curPg, curSess);
      if (revErr) return revErr;
      const leaseErr = this.checkLeaseConflict(sp, curPg.label, params.actor, reqAgentKey, curPg, curSess);
      if (leaseErr) return leaseErr;
      const freezeErr = this.checkTakeoverFreeze(sp, curPg.label, params.actor, curPg, curSess);
      if (freezeErr) return freezeErr;

      sp.activePage = curPg.label;
      return runPageOp(curPg, curSess);
    });
  }

  /**
   * Executes a multi-step async JavaScript browser automation script in one invocation
   * with full Ego-compatible `taskSpace` / `page` / `network` / `cdp` helpers preloaded.
   */
  async runScript(params: RpcMethods["browser.run"]["params"]): Promise<RpcResult<"browser.run">> {
    const t0 = Date.now();
    const timeoutMs = Math.max(1000, Math.min(115_000, params.timeoutMs ?? 60_000));
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    let lastSpaceId = params.spaceId;
    let leaseAborted = false;

    const assertLeaseActive = () => {
      if (leaseAborted) {
        throw makeEngineError("LEASE_ABORTED", "浏览器脚本租约已中止（超时或已结束），拒绝继续操作页面");
      }
    };

    const fakeConsole = {
      log: (...args: unknown[]) => stdoutLines.push(format(...args)),
      info: (...args: unknown[]) => stdoutLines.push(format(...args)),
      warn: (...args: unknown[]) => stderrLines.push(format(...args)),
      error: (...args: unknown[]) => stderrLines.push(format(...args)),
    };

    const makePageHandle = (spaceId: string, pageLabel: string) => {
      const actOn = (op: RpcMethods["browser.act"]["params"]["op"], extra: Partial<RpcMethods["browser.act"]["params"]> = {}) => {
        assertLeaseActive();
        return this.act({ ...extra, op, spaceId, page: pageLabel, agentKey: params.agentKey, actor: "agent" });
      };
      const getSess = () => this.getActiveSession(spaceId, pageLabel);

      const guardedInsertText = async (text: string) => {
        assertLeaseActive();
        const sp = this.spaces.get(spaceId);
        if (!sp) throw makeEngineError("not_found", `浏览器空间 ${spaceId} 不存在`);
        const fastLeaseErr = this.checkLeaseConflict(sp, pageLabel, "agent", params.agentKey);
        if (fastLeaseErr) throw makeEngineError("SPACE_LEASE_CONFLICT", fastLeaseErr.note || "SPACE_LEASE_CONFLICT");
        const fastFreezeErr = this.checkTakeoverFreeze(sp, pageLabel, "agent");
        if (fastFreezeErr) throw makeEngineError("TAKEN_OVER", fastFreezeErr.note || "TAKEN_OVER");

        return this.withPageWriteLock(spaceId, pageLabel, async () => {
          assertLeaseActive();
          const curSp = this.spaces.get(spaceId);
          if (!curSp) throw makeEngineError("not_found", `浏览器空间 ${spaceId} 不存在`);
          const leaseErr = this.checkLeaseConflict(curSp, pageLabel, "agent", params.agentKey);
          if (leaseErr) throw makeEngineError("SPACE_LEASE_CONFLICT", leaseErr.note || "SPACE_LEASE_CONFLICT");
          const freezeErr = this.checkTakeoverFreeze(curSp, pageLabel, "agent");
          if (freezeErr) throw makeEngineError("TAKEN_OVER", freezeErr.note || "TAKEN_OVER");
          const s = this.getActiveSession(spaceId, pageLabel);
          if (!s) throw makeEngineError("not_found", "页面未打开");
          await s.insertText(text);
        });
      };

      const pickSnapshotOpts = (opts?: { scope?: "viewport" | "full_page" | "subtree"; root?: string; diff?: boolean; maxChars?: number }) => ({
        ...(opts?.scope ? { scope: opts.scope } : {}),
        ...(opts?.root ? { root: opts.root } : {}),
        ...(opts?.diff !== undefined ? { diff: opts.diff } : {}),
        ...(opts?.maxChars !== undefined ? { maxChars: opts.maxChars } : {}),
      });

      return {
        label: pageLabel,
        spaceId,
        get targetId() {
          return getSess()?.targetId ?? "";
        },
        url: async () => {
          const s = getSess();
          if (s) await s.refreshNavState();
          return s?.url ?? "";
        },
        title: async () => {
          const s = getSess();
          if (s) await s.refreshNavState();
          return s?.title ?? "";
        },
        info: async () => {
          const s = getSess();
          if (s) await s.refreshNavState();
          return {
            label: pageLabel,
            spaceId,
            targetId: s?.targetId ?? "",
            url: s?.url ?? "",
            title: s?.title ?? "",
            dialog: s?.getDialog() ?? null,
            networkCount: s?.getNetworkCount() ?? 0,
          };
        },
        goto: async (url: string, opts?: { timeout?: number }) =>
          actOn("navigate", { url, ...(opts?.timeout !== undefined ? { timeoutMs: opts.timeout } : {}) }),
        reload: async (opts?: { timeout?: number }) =>
          actOn("reload", { ...(opts?.timeout !== undefined ? { timeoutMs: opts.timeout } : {}) }),
        goBack: async () => actOn("back"),
        goForward: async () => actOn("forward"),
        snapshot: async (opts?: { scope?: "viewport" | "full_page" | "subtree"; root?: string; diff?: boolean; maxChars?: number }) => {
          const r = await actOn("snapshot", pickSnapshotOpts(opts));
          return r.snapshot ?? "";
        },
        snapshotFull: async (opts?: { scope?: "viewport" | "full_page" | "subtree"; root?: string; diff?: boolean; maxChars?: number }) =>
          actOn("snapshot", pickSnapshotOpts(opts)),
        screenshot: async (opts?: { path?: string; fullPage?: boolean }) => {
          const outPath = opts?.path ?? join(tmpdir(), `hp-shot-${Date.now()}.png`);
          const r = await actOn("screenshot", { path: outPath, ...(opts?.fullPage !== undefined ? { fullPage: opts.fullPage } : {}) });
          return r.screenshotPath ?? outPath;
        },
        click: async (target: string, opts?: { label?: string; snapshotId?: string }) =>
          actOn("click", {
            target,
            ...(opts?.label ? { label: opts.label } : {}),
            ...(opts?.snapshotId ? { snapshotId: opts.snapshotId } : {}),
          }),
        dblclick: async (target: string, opts?: { label?: string; snapshotId?: string }) =>
          actOn("dblclick", {
            target,
            ...(opts?.label ? { label: opts.label } : {}),
            ...(opts?.snapshotId ? { snapshotId: opts.snapshotId } : {}),
          }),
        hover: async (target: string, opts?: { label?: string; snapshotId?: string }) =>
          actOn("hover", {
            target,
            ...(opts?.label ? { label: opts.label } : {}),
            ...(opts?.snapshotId ? { snapshotId: opts.snapshotId } : {}),
          }),
        fill: async (target: string, value: string, opts?: { snapshotId?: string }) =>
          actOn("fill", {
            target,
            value,
            ...(opts?.snapshotId ? { snapshotId: opts.snapshotId } : {}),
          }),
        type: async (target: string, value: string) => actOn("type", { target, value }),
        selectOption: async (target: string, value: string | { label?: string; value?: string; index?: number }) => {
          const v = typeof value === "string" ? value : (value?.value ?? value?.label ?? String(value?.index ?? 0));
          return actOn("select", { target, value: v });
        },
        press: async (targetOrKey: string, maybeKey?: string) =>
          maybeKey !== undefined
            ? actOn("press", { target: targetOrKey, key: maybeKey })
            : actOn("press", { key: targetOrKey }),
        scroll: async (deltaY = 480, deltaX = 0) => actOn("scroll", { deltaY, deltaX }),
        waitForURL: async (url: string, opts?: { timeout?: number }) =>
          actOn("wait", { waitKind: "url", url, ...(opts?.timeout !== undefined ? { timeoutMs: opts.timeout } : {}) }),
        waitForSelector: async (target: string, opts?: { timeout?: number }) =>
          actOn("wait", { waitKind: "selector", target, ...(opts?.timeout !== undefined ? { timeoutMs: opts.timeout } : {}) }),
        waitForResponse: async (filter: string, opts?: { timeout?: number; includeBuffered?: boolean; status?: number; includeBody?: boolean }) => {
          const r = await actOn("net_wait", {
            filter,
            ...(opts?.timeout !== undefined ? { timeoutMs: opts.timeout } : {}),
            includeBuffered: opts?.includeBuffered ?? false,
            includeBody: opts?.includeBody ?? true,
            ...(opts?.status !== undefined ? { expect: { status: opts.status } } : {}),
          });
          return r.response;
        },
        waitForFunction: async (fnOrExpr: string | ((arg?: unknown) => unknown), arg?: unknown, opts?: { timeout?: number }) => {
          const expression =
            typeof fnOrExpr === "function"
              ? `(${fnOrExpr.toString()})(${JSON.stringify(arg)})`
              : fnOrExpr;
          return actOn("wait", { waitKind: "function", expression, ...(opts?.timeout !== undefined ? { timeoutMs: opts.timeout } : {}) });
        },
        waitForLoadState: async (_state?: string, opts?: { timeout?: number }) =>
          actOn("wait", { waitKind: "load", ...(opts?.timeout !== undefined ? { timeoutMs: opts.timeout } : {}) }),
        waitForTimeout: async (ms: number) => delay(Math.min(ms, 15_000)),
        waitForEvent: async (event: "popup", opts?: { timeout?: number }) => {
          assertLeaseActive();
          if (event !== "popup") throw new Error(`暂不支持 waitForEvent("${event}")`);
          const pop = await this.waitForPopup(spaceId, opts?.timeout ?? 12_000);
          return makePageHandle(spaceId, pop.label);
        },
        waitForHuman: async (opts?: { selector?: string; timeout?: number }) =>
          actOn("wait", {
            waitKind: "human",
            ...(opts?.selector ? { target: opts.selector } : {}),
            ...(opts?.timeout !== undefined ? { timeoutMs: opts.timeout } : {}),
          }),
        verify: async (expect: NonNullable<RpcMethods["browser.act"]["params"]["expect"]>) => {
          const r = await actOn("verify", { expect });
          return r.verified;
        },
        evaluate: async (fnOrExpr: string | ((arg?: unknown) => unknown), arg?: unknown) => {
          const expression =
            typeof fnOrExpr === "function"
              ? `(${fnOrExpr.toString()})(${JSON.stringify(arg)})`
              : fnOrExpr;
          const r = await actOn("eval", { expression });
          return r.value;
        },
        fetch: async (url: string, opts?: { method?: string; headers?: Record<string, string>; body?: string; timeout?: number }) => {
          const r = await actOn("fetch", {
            url,
            ...(opts?.method ? { method: opts.method } : {}),
            ...(opts?.headers ? { headers: opts.headers } : {}),
            ...(opts?.body !== undefined ? { body: opts.body } : {}),
            ...(opts?.timeout !== undefined ? { timeoutMs: opts.timeout } : {}),
          });
          return r.response;
        },
        cdp: async (cdpMethod: string, cdpParams: Record<string, unknown> = {}) => {
          const r = await actOn("cdp", { cdpMethod, cdpParams });
          return r.value;
        },
        acceptDialog: async (promptText?: string) => actOn("dialog", { accept: true, promptText }),
        dismissDialog: async () => actOn("dialog", { accept: false }),
        setInputFiles: async (target: string, files: string[]) => actOn("upload", { target, files }),
        close: async () => actOn("tabs", { tabAction: "close", page: pageLabel }),
        mouse: {
          click: async (x: number, y: number, opts?: { label?: string }) =>
            actOn("click", { x, y, ...(opts?.label ? { label: opts.label } : {}) }),
          move: async (x: number, y: number, opts?: { label?: string }) =>
            actOn("hover", { x, y, ...(opts?.label ? { label: opts.label } : {}) }),
          wheel: async (deltaX: number, deltaY: number) => actOn("scroll", { deltaX, deltaY }),
          drag: async (x: number, y: number, toX: number, toY: number) => actOn("drag", { x, y, toX, toY }),
        },
        keyboard: {
          press: async (key: string) => actOn("press", { key }),
          type: async (text: string) => guardedInsertText(text),
          insertText: async (text: string) => guardedInsertText(text),
        },
        network: {
          list: async (opts?: { filter?: string; resourceTypes?: string[]; limit?: number }) =>
            (
              await this.inspectNetwork({
                spaceId,
                page: pageLabel,
                action: "list",
                ...(opts?.filter ? { filter: opts.filter } : {}),
                ...(opts?.resourceTypes ? { resourceTypes: opts.resourceTypes } : {}),
                ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
              })
            ).requests ?? [],
          body: async (requestId: string) =>
            (await this.inspectNetwork({ spaceId, page: pageLabel, action: "body", requestId })).body,
          wait: async (filter: string, opts?: { timeout?: number; includeBuffered?: boolean; status?: number; includeBody?: boolean }) => {
            const r = await actOn("net_wait", {
              filter,
              ...(opts?.timeout !== undefined ? { timeoutMs: opts.timeout } : {}),
              ...(opts?.includeBuffered !== undefined ? { includeBuffered: opts.includeBuffered } : {}),
              ...(opts?.includeBody !== undefined ? { includeBody: opts.includeBody } : {}),
              ...(opts?.status !== undefined ? { expect: { status: opts.status } } : {}),
            });
            return r.response;
          },
          clear: async () => {
            await actOn("net_clear");
          },
        },
      };
    };

    const makeSpaceHandle = (sp: ManagedSpace) => {
      lastSpaceId = sp.id;
      return {
        spaceId: sp.id,
        name: sp.name,
        get ownership() {
          return sp.ownership;
        },
        page: (label = "p1") => makePageHandle(sp.id, label),
        pages: async () => sp.pages.map((p) => makePageHandle(sp.id, p.label)),
        tabs: async () => this.summarizeSpace(sp, false).pages,
        newPage: async (url = "about:blank") => {
          assertLeaseActive();
          const res = await this.act({
            op: "tabs",
            tabAction: "open",
            spaceId: sp.id,
            url,
            agentKey: params.agentKey,
            actor: "agent",
          });
          if (!res.ok) {
            throw makeEngineError(res.code || "TAB_OPEN_FAILED", res.note || "新建页签失败");
          }
          return makePageHandle(sp.id, res.page);
        },
        handOff: async (reason?: string) => {
          assertLeaseActive();
          return this.act({ op: "handoff", spaceId: sp.id, reason, agentKey: params.agentKey, actor: "agent" });
        },
        finish: async (opts?: { keep?: string[] }) => {
          assertLeaseActive();
          return this.act({ op: "finish", spaceId: sp.id, keep: opts?.keep ?? [], agentKey: params.agentKey, actor: "agent" });
        },
        cdp: async (method: string, cdpParams: Record<string, unknown> = {}) => {
          assertLeaseActive();
          const curSp = this.spaces.get(sp.id);
          if (!curSp) throw makeEngineError("not_found", `浏览器空间 ${sp.id} 不存在`);
          const leaseErr = this.checkLeaseConflict(curSp, curSp.activePage || "p1", "agent", params.agentKey);
          if (leaseErr) throw makeEngineError("SPACE_LEASE_CONFLICT", leaseErr.note || "SPACE_LEASE_CONFLICT");
          const freezeErr = this.checkTakeoverFreeze(curSp, curSp.activePage || "p1", "agent");
          if (freezeErr) throw makeEngineError("TAKEN_OVER", freezeErr.note || "TAKEN_OVER");
          return this.pool.browserCdp(method, cdpParams);
        },
      };
    };

    const assertSpaceProfileCompatible = (sp: ManagedSpace): void => {
      const wantMode = params.profileMode;
      const wantProfileId = params.profileId?.trim();
      const targetMode: "persistent" | "ephemeral" = sp.browserContextId ? "ephemeral" : "persistent";
      if (wantMode && targetMode !== wantMode) {
        throw makeEngineError(
          "PROFILE_MISMATCH",
          `空间 ${sp.id} 的隔离模式为 ${targetMode}，与请求的 ${wantMode} 不一致，已拒绝混用 [PROFILE_MISMATCH]`,
        );
      }
      if (wantProfileId && sp.profileId !== wantProfileId) {
        throw makeEngineError(
          "PROFILE_MISMATCH",
          `空间 ${sp.id} 使用的 Profile 为 ${sp.profileId}，与请求的 ${wantProfileId} 不一致，已拒绝混用 [PROFILE_MISMATCH]`,
        );
      }
    };

    const createFreshDedicatedSpace = async (name: string) => {
      const reqAgentKey = params.agentKey?.trim() || undefined;
      const ck = params.createKey?.trim() || undefined;
      let sp: ManagedSpace;
      let isNewSpace = true;
      if (ck) {
        // Must share the exact same single-flight key namespace as `open({ createKey })`.
        const flightKey = `create:${reqAgentKey ?? ""}\0${ck}`;
        const res = await this.getOrCreateSpaceByKey(
          flightKey,
          () =>
            [...this.spaces.values()].find(
              (s) => s.createKey === ck && (reqAgentKey ? !s.ownerAgentId || s.ownerAgentId === reqAgentKey : !s.ownerAgentId),
            ),
          () =>
            this.allocateNewSpace({
              name,
              actor: "agent",
              agentKey: reqAgentKey,
              createKey: ck,
              profileMode: params.profileMode,
              profileId: params.profileId,
            }),
        );
        sp = res.sp;
        isNewSpace = res.isNewSpace;
        if (!isNewSpace) {
          assertSpaceProfileCompatible(sp);
        }
      } else {
        sp = await this.allocateNewSpace({
          name,
          actor: "agent",
          agentKey: reqAgentKey,
          profileMode: params.profileMode,
          profileId: params.profileId,
        });
      }
      if (!sp.pages.length) {
        try {
          await this.ensurePage(sp, "p1", "about:blank", "agent");
        } catch (err) {
          if (isNewSpace && sp.pages.length === 0) {
            if (sp.browserContextId) void this.pool.disposeBrowserContext(sp.browserContextId);
            this.spaces.delete(sp.id);
            this.recentPopupsBySpace.delete(sp.id);
            this.popupWaiters.delete(sp.id);
            if (this.activeSpaceId === sp.id) this.activeSpaceId = this.spaces.keys().next().value ?? null;
          }
          throw err;
        }
      }
      this.emitSpaceChanged(sp);
      return makeSpaceHandle(sp);
    };

    const taskSpace = async (nameOrId?: string) => {
      assertLeaseActive();
      const want = nameOrId?.trim();
      const reqAgentKey = params.agentKey?.trim() || undefined;
      if (want) {
        const existing = [...this.spaces.values()].find(
          (s) =>
            (s.id === want || s.name === want) &&
            (reqAgentKey ? !s.ownerAgentId || s.ownerAgentId === reqAgentKey : !s.ownerAgentId),
        );
        if (existing) {
          assertSpaceProfileCompatible(existing);
          if (!existing.pages.length) {
            await this.ensurePage(existing, "p1", "about:blank", "agent");
          }
          return makeSpaceHandle(existing);
        }
        return createFreshDedicatedSpace(want);
      }

      if (params.spaceId?.trim()) {
        const sp = this.resolveSpace(params.spaceId);
        assertSpaceProfileCompatible(sp);
        const leaseErr = this.checkLeaseConflict(sp, sp.activePage || "p1", "agent", reqAgentKey);
        if (leaseErr) throw makeEngineError("SPACE_LEASE_CONFLICT", leaseErr.note || "SPACE_LEASE_CONFLICT");
        if (!sp.pages.length) {
          await this.ensurePage(sp, "p1", "about:blank", "agent");
        }
        return makeSpaceHandle(sp);
      }

      return createFreshDedicatedSpace("AI 浏览任务");
    };

    const listTaskSpaces = async () => [...this.spaces.values()].map((s) => this.summarizeSpace(s, false));
    const claimTaskSpace = async (id: string) => {
      assertLeaseActive();
      const sp = this.resolveSpace(id);
      assertSpaceProfileCompatible(sp);
      const reqAgentKey = params.agentKey?.trim() || undefined;
      const leaseErr = this.checkLeaseConflict(sp, sp.activePage || "p1", "agent", reqAgentKey);
      if (leaseErr) throw makeEngineError("SPACE_LEASE_CONFLICT", leaseErr.note || "SPACE_LEASE_CONFLICT");
      if (sp.ownership !== "agentWorking") {
        throw makeEngineError(
          "TAKEN_OVER",
          "当前空间由用户接管或等待人工协助，仅可由用户主动交还控制权 [TAKEN_OVER]",
        );
      }
      if (!sp.ownerAgentId && reqAgentKey) {
        sp.ownerAgentId = reqAgentKey;
        if (!sp.agentKey) sp.agentKey = reqAgentKey;
        sp.revision += 1;
        sp.updatedAt = Date.now();
        this.emitSpaceChanged(sp);
      }
      if (!sp.pages.length) {
        await this.ensurePage(sp, "p1", "about:blank", "agent");
      }
      return makeSpaceHandle(sp);
    };
    const takeOverTaskSpace = claimTaskSpace;

    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
      ...args: string[]
    ) => (...vals: unknown[]) => Promise<unknown>;

    let timedOut = false;
    let timeoutHandle: NodeJS.Timeout | undefined;
    try {
      const fn = new AsyncFunction(
        "taskSpace",
        "listTaskSpaces",
        "claimTaskSpace",
        "takeOverTaskSpace",
        "console",
        params.script,
      );
      const execPromise = fn(taskSpace, listTaskSpaces, claimTaskSpace, takeOverTaskSpace, fakeConsole);
      const result = await Promise.race([
        execPromise,
        new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(() => {
            timedOut = true;
            leaseAborted = true;
            reject(new Error(`浏览器脚本执行超时（${timeoutMs}ms）`));
          }, timeoutMs);
          timeoutHandle.unref?.();
        }),
      ]);
      const sp = lastSpaceId ? this.spaces.get(lastSpaceId) : undefined;
      return {
        ok: true,
        stdout: stdoutLines.join("\n"),
        stderr: stderrLines.join("\n"),
        ...(result !== undefined ? { result } : {}),
        ...(lastSpaceId ? { spaceId: lastSpaceId } : {}),
        ...(sp?.portalId ? { portalId: sp.portalId } : {}),
        durationMs: Date.now() - t0,
      };
    } catch (err) {
      const sp = lastSpaceId ? this.spaces.get(lastSpaceId) : undefined;
      return {
        ok: false,
        stdout: stdoutLines.join("\n"),
        stderr: stderrLines.join("\n"),
        ...(lastSpaceId ? { spaceId: lastSpaceId } : {}),
        ...(sp?.portalId ? { portalId: sp.portalId } : {}),
        durationMs: Date.now() - t0,
        ...(timedOut ? { timedOut: true } : {}),
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      leaseAborted = true;
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  }

  shutdown(): void {
    this.unsubPopup();
    this.unsubDestroyed();
    for (const sp of this.spaces.values()) {
      for (const pg of sp.pages) pg.unsubNet?.();
    }
    this.spaces.clear();
    this.pageWriteLocks.clear();
    this.creatingByKey.clear();
    this.activeSpaceId = null;
    this.pool.closeAll();
  }
}

export const AI_BROWSER_SKILL_GUIDE = `# Herdr Pocket Built-in AI Browser (Cross-Platform Chromium CDP)

Cross-platform (macOS / Windows / Linux) resident Chromium CDP browser built into \`herdr-pocket\`, with live full-width Tab streaming, real mouse/keyboard input, popup adoption, and always-on network packet/response-body inspection.

## Quick Multi-Step Script (Recommended — parity with ego-browser nodejs)

\`\`\`bash
herdr-pocket browser run <<'EOF'
const task = await taskSpace("bilibili search");
const page = task.page("p1");
await page.goto("https://www.bilibili.com");
console.log(await page.snapshot());

const popupPromise = page.waitForEvent("popup");
await page.fill("input.nav-search-input", "国际空间站");
await page.press("input.nav-search-input", "Enter");
const p2 = await popupPromise;
await p2.waitForLoadState();

const resPromise = p2.waitForResponse("/x/web-interface/wbi/search/type");
await p2.click("text=最新发布");
const api = await resPromise;
console.log({ status: api.status, count: api.json?.data?.result?.length });
EOF
\`\`\`

## Structured Single Commands (share the same resident browser spaces!)

- \`herdr-pocket browser doctor\` — check detected Chromium/headless-shell binary & capabilities
- \`herdr-pocket browser status\` — list live AI browser spaces, tabs, and network counts
- \`herdr-pocket browser open <url> [--space <id>] [--label <name>] [--agent <key>] [--create-key <key>] [--new-space] [--profile-mode persistent|ephemeral]\`
- \`herdr-pocket browser snapshot [--space <id>] [--page <p>] [--full-page] [--diff] [--subtree <@eN>]\`
- \`herdr-pocket browser click|dblclick|hover <@eN|text=...|css> [--space <id>] [--page <p>]\`
- \`herdr-pocket browser fill|type|select <target> <value>\`
- \`herdr-pocket browser press <key> [target]\` (real CDP key events: Enter, Escape, ControlOrMeta+a, etc.)
- \`herdr-pocket browser scroll [deltaY]\`
- \`herdr-pocket browser wait --kind <url|selector|response|function|load|human|timeout> <value>\`
- \`herdr-pocket browser verify [--url ...] [--title ...] [--selector ...] [--text ...]\`
- \`herdr-pocket browser net list [--filter <url>] [--type XHR,Fetch]\`
- \`herdr-pocket browser net body <requestId>\`
- \`herdr-pocket browser net wait <url-pattern> [--timeout <ms>]\`
- \`herdr-pocket browser net clear\`
- \`herdr-pocket browser eval <js-expression>\`
- \`herdr-pocket browser fetch <url> [--method POST] [--body ...]\`
- \`herdr-pocket browser cdp <Method> [jsonParams]\`
- \`herdr-pocket browser screenshot [absPath] [--full-page]\`
- \`herdr-pocket browser tabs list|open|switch|close [page|url]\`
- \`herdr-pocket browser handoff|takeover|popout|finish\`（\`resume\` 仅限用户在界面主动交还控制权）
`;
