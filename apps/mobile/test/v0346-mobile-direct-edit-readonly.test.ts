/**
 * Permanent regression & contract suite for v0.3.46-beta.1 Track A Mobile parity:
 *  - MobileFileViewer prominent 1-tap Header edit/save action
 *  - Explicit read-only badge + specific Chinese reason (never silently hidden)
 *  - Real runtime execution of resolveMobileWorkspaceRelPath & evaluateMobileFileEditability
 *    (macOS /private aliases, file:// URIs, Windows backslashes/drive-case, offline host, .git, >5MB)
 */
import assert from "node:assert/strict";
import test from "node:test";
import ts from "typescript";
import { FILES_LIMITS } from "../../../packages/protocol/src/index.ts";

const STUBBED_EXACT = new Set([
  "react",
  "react-native",
  "@shopify/flash-list",
  "react-native-paper",
  "react-native-safe-area-context",
  "expo-clipboard",
  "@expo/vector-icons",
]);

const STUBBED_REL_SUFFIXES = [
  "/modules/pocket-native",
  "/lib/codeHighlight",
  "/lib/fileFullLoad",
  "/lib/chunkedBinaryFetch",
  "/lib/fileLinks",
  "/lib/filePreview",
  "/lib/markdown",
  "/lib/layoutMetrics",
  "/lib/relay",
  "/lib/mediaReadQueue",
  "/lib/videoAttachments",
  "/lib/auth",
  "/lib/session",
  "/lib/store",
  "/theme/theme",
  "/theme/tokens",
  "/components/md",
  "/components/DocumentImage",
  "/lib/documentMedia",
  "/components/MobileLightboxModal",
  "/components/MobileRichPreviewRenderers",
  "/components/pocket",
  "/components/ui",
];

interface NodeFsLike {
  readFileSync: (p: string, enc: string) => string;
}

interface NodeUrlLike {
  fileURLToPath: (u: URL | string) => string;
}

interface NodeModuleLike {
  registerHooks: (hooks: {
    resolve?: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (specifier: string, context: { parentURL?: string }) => unknown,
    ) => unknown;
    load?: (
      url: string,
      context: unknown,
      nextLoad: (url: string, context: unknown) => unknown,
    ) => unknown;
  }) => void;
}

const fsSpec = "node:fs";
const urlSpec = "node:url";
const modSpec = "node:module";
const nodeFs = (await import(fsSpec)) as NodeFsLike;
const nodeUrl = (await import(urlSpec)) as NodeUrlLike;
const nodeModule = (await import(modSpec)) as NodeModuleLike;

const PROTOCOL_ENTRY_URL = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;

nodeModule.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTOCOL_ENTRY_URL, shortCircuit: true };
    }
    if (STUBBED_EXACT.has(specifier) || specifier.startsWith("react/")) {
      return { url: `virtual-mobile-stub:${specifier}`, shortCircuit: true };
    }
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.includes("MobileFileViewer.tsx")) {
      const resolved = new URL(specifier, context.parentURL).pathname;
      if (STUBBED_REL_SUFFIXES.some((sfx) => resolved.endsWith(sfx))) {
        return { url: `virtual-mobile-stub:${specifier}`, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("virtual-mobile-stub:")) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const noop = () => null;
          const proxy = new Proxy(noop, {
            get(_t, prop) {
              if (prop === "__esModule") return true;
              if (prop === "default") return proxy;
              if (prop === "memo") return (x) => x;
              return noop;
            },
          });
          export default proxy;
          export const memo = (x) => x;
          export const useCallback = noop;
          export const useEffect = noop;
          export const useMemo = noop;
          export const useRef = noop;
          export const useState = noop;
          export const jsx = noop;
          export const jsxs = noop;
          export const Fragment = noop;
          export const Image = noop;
          export const Linking = {};
          export const Modal = noop;
          export const Pressable = noop;
          export const RefreshControl = noop;
          export const ScrollView = noop;
          export const TextInput = noop;
          export const View = noop;
          export const FlashList = noop;
          export const Text = noop;
          export const useSafeAreaInsets = noop;
          export const MaterialCommunityIcons = noop;
          export const PocketNative = null;
          export const detectCodeLanguage = noop;
          export const tokenizeCodeLine = noop;
          export const isAbortError = noop;
          export const loadFileFull = noop;
          export const fetchMobileFileChunksConcurrent = noop;
          export const MOBILE_BINARY_CHUNK_REQUEST_BYTES = 262144;
          export const MOBILE_BINARY_PREVIEW_MAX_BYTES = 16777216;
          export const MOBILE_LIGHTBOX_FIT_ZOOM = 1;
          export const MOBILE_LIGHTBOX_ROTATION_STEP_DEG = 90;
          export const MOBILE_LIGHTBOX_ZOOM_EPSILON = 0.01;
          export const bytesToBase64 = noop;
          export const clampLightboxZoom = noop;
          export const computeFittedImageBox = noop;
          export const countPdfPages = noop;
          export const decodeBase64ToBytes = noop;
          export const detectMobilePreviewKind = noop;
          export const formatJsonPreview = noop;
          export const formatLightboxZoomPercent = noop;
          export const getFileExtension = noop;
          export const inferMobilePreviewMime = noop;
          export const isMobileBinaryTablePath = noop;
          export const isMobileImagePath = noop;
          export const normalizeRotationDeg = noop;
          export const parseDelimitedTable = noop;
          export const parseDocxBuffer = noop;
          export const parseJsonTable = noop;
          export const parseLegacyDocFallback = noop;
          export const parseLegacyXlsBuffer = noop;
          export const parseOdsBuffer = noop;
          export const parseOdtBuffer = noop;
          export const parsePptxBuffer = noop;
          export const parseRtfText = noop;
          export const parseXlsxBuffer = noop;
          export const shouldChunkFetchBinaryPreview = noop;
          export const stepLightboxZoom = noop;
          export const wrapLightboxIndex = noop;
          export const fixCjkEmphasis = noop;
          export const horizontalPad = noop;
          export const call = noop;
          export const ensureDirectLinkNow = noop;
          export const getDirectEndpoint = noop;
          export const makeMobileDirSwrKey = noop;
          export const sharedMobileDirSwrCache = {};
          export const withMobileFolderPriority = noop;
          export const MOBILE_RELAY_MEDIA_MAX_BYTES = 134217728;
          export const buildMobileMediaCacheKey = noop;
          export const fetchMobileMediaViaRelayChunks = noop;
          export const inferMobileMediaMime = noop;
          export const isMobileAudioPath = noop;
          export const isMobileStreamableMediaPath = noop;
          export const isMobileVideoPath = noop;
          export const resolveMobileDirectMediaStreamUrl = noop;
          export const resolveMobileMediaStreamSource = noop;
          export const shouldAutoLoadMobileMediaViaRelay = noop;
          export const loadToken = noop;
          export const friendlyError = noop;
          export const useLive = noop;
          export const useSettings = noop;
          export const usePalette = noop;
          export const fonts = {};
          export const radius = {};
          export const space = {};
          export const Md = noop;
          export const MdImageContext = {};
          export const DocumentImage = noop;
          export const useHtmlImageResolver = noop;
          export const chooseImageUri = noop;
          export const imageReadKey = noop;
          export const isDocumentIllustration = noop;
          export const resolveDocumentLink = noop;
          export const MobileLightboxModal = noop;
          export const MobileDataGrid = noop;
          export const MobileDocViewer = noop;
          export const MobileHtmlPreviewView = noop;
          export const MobileInteractiveImageStage = noop;
          export const MobilePdfPreviewCard = noop;
          export const MobileSlideViewer = noop;
          export const MobileSvgViewer = noop;
          export const PocketActionSheet = noop;
          export const PocketButton = noop;
          export const PocketDialog = noop;
          export const PocketSpinner = noop;
          export const EmptyState = noop;
          export const PocketToast = noop;
        `,
      };
    }
    if (url.endsWith("MobileFileViewer.tsx")) {
      const filePath = nodeUrl.fileURLToPath(url);
      const sourceText = nodeFs.readFileSync(filePath, "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const mobileViewerMod = await import("../src/components/MobileFileViewer.tsx");
const {
  canEditMobileFile,
  evaluateMobileFileEditability,
  resolveMobileWorkspaceRelPath,
} = mobileViewerMod;

test("resolveMobileWorkspaceRelPath normalizes macOS /private aliases, file:// URIs, repeated slashes, and Windows backslashes/drive-case", () => {
  assert.equal(
    resolveMobileWorkspaceRelPath("/private/var/folders/demo/proj/src/app.ts", undefined, "/var/folders/demo/proj"),
    "src/app.ts",
  );
  assert.equal(
    resolveMobileWorkspaceRelPath("/var/folders/demo/proj/src/app.ts", undefined, "/private/var/folders/demo/proj"),
    "src/app.ts",
  );
  assert.equal(
    resolveMobileWorkspaceRelPath("file:///private/tmp/work/src/index.ts", undefined, "/tmp/work"),
    "src/index.ts",
  );
  assert.equal(
    resolveMobileWorkspaceRelPath("c:\\Users\\demo\\proj\\src\\main.ts", undefined, "C:/Users/demo/proj"),
    "src/main.ts",
  );
  assert.equal(
    resolveMobileWorkspaceRelPath("/tmp/work/../outside/secret.ts", undefined, "/tmp/work"),
    null,
  );
  assert.equal(
    resolveMobileWorkspaceRelPath("/etc/hosts", undefined, "/tmp/work"),
    null,
  );
});

test("evaluateMobileFileEditability returns explicit Chinese read-only reasons for every non-editable state", () => {
  const validSlice = {
    path: "src/app.ts",
    size: 20,
    mtime: 1_700_000_000_000,
    binary: false,
    kind: "text" as const,
    truncated: false,
    offset: 0,
    bytes: 20,
    text: "export const a = 1;\n",
  };

  assert.deepEqual(
    evaluateMobileFileEditability({
      slice: validSlice,
      fullText: validSlice.text,
      loadNotice: null,
      isImage: false,
      isVideo: false,
      writePath: "src/app.ts",
      hostOffline: false,
    }),
    { canEdit: true, reason: null },
  );

  assert.equal(
    canEditMobileFile({
      slice: validSlice,
      fullText: validSlice.text,
      loadNotice: null,
      isImage: false,
      isVideo: false,
      writePath: "src/app.ts",
    }),
    true,
  );

  // Offline host
  const offline = evaluateMobileFileEditability({
    slice: validSlice,
    fullText: validSlice.text,
    loadNotice: null,
    isImage: false,
    isVideo: false,
    writePath: "src/app.ts",
    hostOffline: true,
  });
  assert.equal(offline.canEdit, false);
  assert.match(offline.reason ?? "", /离线/);

  // Binary / image
  const img = evaluateMobileFileEditability({
    slice: { ...validSlice, binary: true, kind: "image", text: undefined },
    fullText: "",
    loadNotice: null,
    isImage: true,
    isVideo: false,
    writePath: "img.png",
  });
  assert.equal(img.canEdit, false);
  assert.match(img.reason ?? "", /纯文本或代码/);

  // Truncated
  const trunc = evaluateMobileFileEditability({
    slice: { ...validSlice, truncated: true },
    fullText: validSlice.text,
    loadNotice: null,
    isImage: false,
    isVideo: false,
    writePath: "big.log",
  });
  assert.equal(trunc.canEdit, false);
  assert.match(trunc.reason ?? "", /截断/);

  // Outside workspace
  const outside = evaluateMobileFileEditability({
    slice: validSlice,
    fullText: validSlice.text,
    loadNotice: null,
    isImage: false,
    isVideo: false,
    writePath: null,
  });
  assert.equal(outside.canEdit, false);
  assert.match(outside.reason ?? "", /工作目录/);

  // .git internal file
  const dotGit = evaluateMobileFileEditability({
    slice: validSlice,
    fullText: validSlice.text,
    loadNotice: null,
    isImage: false,
    isVideo: false,
    writePath: ".git/config",
  });
  assert.equal(dotGit.canEdit, false);
  assert.match(dotGit.reason ?? "", /\.git/);

  // Oversized > 5MB
  const hugeText = "a".repeat(FILES_LIMITS.writeMax + 1);
  const huge = evaluateMobileFileEditability({
    slice: validSlice,
    fullText: hugeText,
    loadNotice: null,
    isImage: false,
    isVideo: false,
    writePath: "huge.txt",
  });
  assert.equal(huge.canEdit, false);
  assert.match(huge.reason ?? "", /上限/);
});

test("MobileFileViewer.tsx wires prominent 1-tap Header Edit/Save buttons and explicit Read-Only badge + strip", () => {
  const src = nodeFs.readFileSync(
    nodeUrl.fileURLToPath(new URL("../src/components/MobileFileViewer.tsx", import.meta.url)),
    "utf8",
  );
  assert.match(src, /accessibilityLabel="编辑文件"/, "Header must expose prominent 1-tap Edit button");
  assert.match(src, /accessibilityLabel=\{`只读：\$\{readOnlyReason\}`\}/, "Header must render explicit Read-Only badge with reason");
  assert.match(src, /`只读 · \$\{readOnlyReason\}`/, "Non-editable text files must show explicit inline read-only explanation strip");
  assert.match(src, /useLive\(\(s\) => s\.devices\[agent\.deviceId\]\?\.online === false\)/, "Must read remote host offline state");
});
