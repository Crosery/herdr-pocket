/**
 * Shared text file encoding catalog, byte-level auto-detection, safe character-boundary
 * slicing, and lossless transcoding shared by protocol, hostd, and desktop clients.
 */

export const FILE_ENCODINGS = [
  "utf-8",
  "utf-8-bom",
  "gb18030",
  "big5",
  "shift_jis",
  "euc-kr",
  "utf-16le",
  "utf-16be",
  "iso-8859-1",
] as const;

export type FileEncoding = (typeof FILE_ENCODINGS)[number];

export interface FileEncodingMeta {
  id: FileEncoding;
  label: string;
  shortLabel: string;
  description: string;
  bom: boolean;
}

export const FILE_ENCODING_CATALOG: readonly FileEncodingMeta[] = [
  { id: "utf-8", label: "UTF-8", shortLabel: "UTF-8", description: "通用 Unicode（无 BOM）", bom: false },
  { id: "utf-8-bom", label: "UTF-8 with BOM", shortLabel: "UTF-8 BOM", description: "带 BOM 标记的 UTF-8", bom: true },
  { id: "gb18030", label: "GB18030 / GBK", shortLabel: "GB18030", description: "简体中文国标编码（兼容 GBK）", bom: false },
  { id: "big5", label: "Big5", shortLabel: "Big5", description: "繁体中文编码", bom: false },
  { id: "shift_jis", label: "Shift-JIS", shortLabel: "Shift-JIS", description: "日文编码", bom: false },
  { id: "euc-kr", label: "EUC-KR", shortLabel: "EUC-KR", description: "韩文编码", bom: false },
  { id: "utf-16le", label: "UTF-16 LE", shortLabel: "UTF-16 LE", description: "小端 UTF-16（含 BOM）", bom: true },
  { id: "utf-16be", label: "UTF-16 BE", shortLabel: "UTF-16 BE", description: "大端 UTF-16（含 BOM）", bom: true },
  { id: "iso-8859-1", label: "ISO-8859-1 (Latin-1)", shortLabel: "Latin-1", description: "西欧单字节编码", bom: false },
] as const;

const ENCODING_META_BY_ID: Record<FileEncoding, FileEncodingMeta> = Object.fromEntries(
  FILE_ENCODING_CATALOG.map((item) => [item.id, item]),
) as Record<FileEncoding, FileEncodingMeta>;

const ENCODING_ALIASES: Record<string, FileEncoding> = {
  "utf-8": "utf-8",
  utf8: "utf-8",
  "utf-8-bom": "utf-8-bom",
  utf8bom: "utf-8-bom",
  "utf8-bom": "utf-8-bom",
  "utf-8 with bom": "utf-8-bom",
  "utf-8-with-bom": "utf-8-bom",
  gb18030: "gb18030",
  gbk: "gb18030",
  gb2312: "gb18030",
  "gb_2312": "gb18030",
  cp936: "gb18030",
  big5: "big5",
  "big5-hkscs": "big5",
  cp950: "big5",
  shift_jis: "shift_jis",
  "shift-jis": "shift_jis",
  sjis: "shift_jis",
  cp932: "shift_jis",
  ms932: "shift_jis",
  "euc-kr": "euc-kr",
  euckr: "euc-kr",
  cp949: "euc-kr",
  "ks_c_5601-1987": "euc-kr",
  "utf-16le": "utf-16le",
  utf16le: "utf-16le",
  "utf-16": "utf-16le",
  "utf-16be": "utf-16be",
  utf16be: "utf-16be",
  "iso-8859-1": "iso-8859-1",
  iso88591: "iso-8859-1",
  "iso8859-1": "iso-8859-1",
  latin1: "iso-8859-1",
  "latin-1": "iso-8859-1",
};

/** UTF-8 BOM byte prefix (`EF BB BF`). */
export const UTF8_BOM_BYTES = new Uint8Array([0xef, 0xbb, 0xbf]);
/** UTF-16LE BOM byte prefix (`FF FE`). */
export const UTF16LE_BOM_BYTES = new Uint8Array([0xff, 0xfe]);
/** UTF-16BE BOM byte prefix (`FE FF`). */
export const UTF16BE_BOM_BYTES = new Uint8Array([0xfe, 0xff]);

/** Minimum byte length required for a UTF-16 BOM file to carry at least one 2-byte code unit. */
const MIN_UTF16_BOM_TEXT_BYTES = 4;
/** Max Private Use Area (PUA) glyph ratio denominator in UTF-16 BOM sniff (1/4 = 25%). */
const UTF16_MAX_PUA_DENOMINATOR = 4;
/** Maximum byte length of a single multi-byte sequence across supported encodings (GB18030 / UTF-8). */
const MAX_MULTIBYTE_CHAR_BYTES = 4;
/** Replacement byte (`?`) emitted when transcoding a character unrepresentable in a legacy charset. */
const UNMAPPABLE_FALLBACK_BYTE = 0x3f;
/** Number of BMP 4-byte GB18030 code pointers (`0x81308130` .. `0x8431A439`). */
const GB18030_BMP_FOUR_BYTE_COUNT = 39_420;
/** Base Unicode code point for non-BMP 4-byte GB18030 linear arithmetic mapping. */
const GB18030_NON_BMP_BASE_CP = 0x10000;
/** High-ratio threshold above which repeated `0xFE`/`0xFF` bytes without ASCII indicate binary garbage. */
const LATIN1_FE_FF_BINARY_RATIO = 0.8;

/** Normalizes any supported encoding name or alias to its canonical `FileEncoding`, or `null` if unknown. */
export function normalizeFileEncoding(raw: unknown): FileEncoding | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().toLowerCase().replace(/\s+/g, " ");
  if (!cleaned) return null;
  return Object.hasOwn(ENCODING_ALIASES, cleaned) ? ENCODING_ALIASES[cleaned]! : null;
}

export function getFileEncodingMeta(encoding: FileEncoding): FileEncodingMeta {
  return ENCODING_META_BY_ID[encoding];
}

export function hasFileEncodingBom(encoding: FileEncoding): boolean {
  return ENCODING_META_BY_ID[encoding].bom;
}

export interface DetectedFileEncoding {
  binary: boolean;
  encoding: FileEncoding;
  bom: boolean;
}

function isDisallowedControlCodeUnit(code: number): boolean {
  if (code === 0x00) return true;
  if (code >= 0x01 && code <= 0x08) return true;
  if (code >= 0x0e && code <= 0x1a) return true;
  if (code >= 0x1c && code <= 0x1f) return true;
  return false;
}

function isDisallowedUtf16BmpCodeUnit(code: number): boolean {
  if (isDisallowedControlCodeUnit(code)) return true;
  // Reject DEL and C1 control characters (U+007F..U+009F)
  if (code >= 0x007f && code <= 0x009f) return true;
  // Reject Unicode noncharacters (U+FDD0..U+FDEF, U+FFFE, U+FFFF) and replacement char (U+FFFD)
  if (code >= 0xfdd0 && code <= 0xfdef) return true;
  if (code === 0xfffd || code === 0xfffe || code === 0xffff) return true;
  return false;
}

function isUtf16CommonTextCodeUnit(code: number): boolean {
  if (code === 0x0009 || code === 0x000a || code === 0x000d) return true;
  if (code >= 0x0020 && code <= 0x007e) return true;
  if (code >= 0x00a0 && code <= 0x00ff) return true;
  if (code >= 0x3000 && code <= 0x30ff) return true;
  if (code >= 0x3400 && code <= 0x9fff) return true;
  if (code >= 0xac00 && code <= 0xd7af) return true;
  if (code >= 0xff00 && code <= 0xffef) return true;
  return false;
}

function hasDisallowedC0ControlBytes(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i += 1) {
    if (isDisallowedControlCodeUnit(bytes[i]!)) return true;
  }
  return false;
}

function isValidUtf16WithBom(
  bytes: Uint8Array,
  littleEndian: boolean,
  isTruncatedSniff: boolean,
  totalSize?: number,
): boolean {
  if (totalSize !== undefined) {
    if (totalSize % 2 !== 0) return false;
    // An exact 2-byte UTF-16 BOM file on disk is a valid empty UTF-16 text file.
    if (totalSize === 2 && bytes.length === 2) return true;
  }
  if (bytes.length < MIN_UTF16_BOM_TEXT_BYTES) return false;
  if (!isTruncatedSniff && bytes.length % 2 !== 0) return false;
  const bodyEnd = bytes.length - ((bytes.length - 2) % 2);
  let i = 2;
  let totalScalars = 0;
  let puaCount = 0;
  let commonTextCount = 0;
  while (i < bodyEnd) {
    const unit = littleEndian
      ? bytes[i]! | (bytes[i + 1]! << 8)
      : (bytes[i]! << 8) | bytes[i + 1]!;
    if (unit >= 0xd800 && unit <= 0xdbff) {
      if (i + 2 >= bodyEnd) {
        // Trailing high surrogate is valid only when truncated at the sniff window boundary.
        if (!isTruncatedSniff) return false;
        break;
      }
      const low = littleEndian
        ? bytes[i + 2]! | (bytes[i + 3]! << 8)
        : (bytes[i + 2]! << 8) | bytes[i + 3]!;
      if (low < 0xdc00 || low > 0xdfff) return false;
      const scalar = 0x10000 + ((unit - 0xd800) << 10) + (low - 0xdc00);
      // Reject plane noncharacters (U+xFFFE / U+xFFFF); ratio-gate supplementary PUA (Planes 15-16).
      if ((scalar & 0xffff) === 0xfffe || (scalar & 0xffff) === 0xffff) {
        return false;
      }
      if (scalar >= 0xf0000) {
        puaCount += 1;
      }
      totalScalars += 1;
      i += 4;
      continue;
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
    if (isDisallowedUtf16BmpCodeUnit(unit)) return false;
    if (unit >= 0xe000 && unit <= 0xf8ff) {
      puaCount += 1;
    } else if (isUtf16CommonTextCodeUnit(unit)) {
      commonTextCount += 1;
    }
    totalScalars += 1;
    i += 2;
  }
  if (puaCount > 0 && (commonTextCount === 0 || puaCount * UTF16_MAX_PUA_DENOMINATOR > totalScalars)) {
    return false;
  }
  return true;
}

function isStrictUtf8(bytes: Uint8Array, isTruncatedSniff: boolean): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: isTruncatedSniff });
    return true;
  } catch {
    return false;
  }
}

// High-frequency script lexicons for deterministic CJK disambiguation (shared parity with Rust backend).
const GB_COMMON_CHARS = new Set(
  "的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行学法所民得经十三之进着等部度家电力里如水化高自二理起小物现实加量都两体制机当使点从业本去把性好应开它合还因由其些然前外天政四日那社义事平形相全表间样与关各重新线内数正心反你明看原又么利比或但质气第向道命此变条只没结解问意建月公无系军很情者最立代想已通并提直题党程展五果料象员革位入常文总次品式活设及管特件长求老头基资边流路级少图山统接知较将组见计别她手角期根论运农指几九区强放决西被干做必战先回则任取据处队南给色光门即保治北造百规热领七海口东导器压志世金增争济阶油思术极交受联什认六共权收证改清己美再采转更单风切打白教速花带安场身车例真务具万每目至达走积示议声报斗完类八离华名确才科张信马节话米整空元况今集温传土许步群广石记需段研界拉林律叫且究观越织装影算低持音众书布复容儿须际商非验连断深难近矿千周委素技备半办青省列习响约支般史感劳便团往酸历市克何除消构府称太准精值号率族维划选标写存候毛亲快效斯院查江型眼王按格养易置派层片始却专状育厂京识适属圆包火住调满县局照参红细引听该铁价严编编码测试保存文件切换缩进换行自动检测识别代码编辑语言状态栏世界",
);

const BIG5_COMMON_CHARS = new Set(
  "繁體測試檔案編輯編碼識別切換支援轉換語言設定確認視窗開啟儲存顯示清單自動檢測輸入輸出處理結果時間資料系統網路連線資訊專案程式設計開發環境執行功能新增修改刪除問題狀態訊息選擇預設內容標題說明版本更新下載上傳記錄錯誤警告成功失敗完成開始結束繼續取消返回搜尋篩選排序全部項目名稱路徑大小類型日期國這為來們時會對發動過說產種面後經進著等電實兩體機當從業開還因些然點與關重新線內數正反明原麼質氣向道變條沒結解問意建無軍情最立代想已通提直題黨程展果象員革位總次設管長頭資邊流路級圖統接較組見計別手角根論運農指幾區強決戰回則任取據處給色門保治規熱領海東導器壓志增爭濟階術極交受聯認權收證改清採轉單風教帶場車務具萬達積示議聲報類離華確科張信馬節話整況集溫傳許群廣記需研界律叫究觀織裝影算持眾書復須際商驗連斷深難近礦週委素技備辦省響約史勞團歷克除消構稱準精號率族維劃選標寫候親效院查眼養置層始專狀廠識適屬圓包調滿縣照參紅細引聽鐵價嚴中文字",
);

const KR_COMMON_CHARS = new Set(
  "이다는은의가을를에한하고로기사용자동감지인코딩테스트파일입니다국어글것수있없되보시간정보설정변경저장열닫삭제추가수정확인취소완료실패오류경고메시지프로그램코드문서텍목록검색결과상태모드버전업데이트연결서버클라이언트내용제목이름경로크기형식날짜대소줄행공백탭바꾸찾만들다른새고침다운로드출력리또만때문위해통관등에서으까부터처럼다함께모두시바매우많적큰작좋나쁜같안녕세요사합반갑습됩였했된할해적화성계체제품서비스환경기능문제해결방법사람세상작끝중간앞뒤위아래왼오른쪽번호단계항값키데이터레타객배함수변상클래스모듈패키지라브러리프레임워크아키텍처디자인개발운영관리분석평가점검확장지원호환보안권인증로그션토큰계정생성조회갱신전송수신응답요청처리대기진행중단재시도복구백업림창메뉴버튼란선택제동기비병렬순차캐시메모리디스크네트워크포트주소도메인브라우저에디터터미널콘솔셸명령인수옵션플래그칙패턴식괄호따옴표쉼마침물음느낌",
);

const JP_COMMON_KANJI = new Set(
  "日本語文字自動判別設定漢字変換作成表示更新削除編集保存確認完了画面入力出力処理結果時間場所方法問題管理利用可能必要情報開発環境実行機能追加変更検索選択開閉行頭尾縮退",
);

type CjkCandidate = "gb18030" | "big5" | "shift_jis" | "euc-kr";
const CJK_CANDIDATES: readonly CjkCandidate[] = ["gb18030", "big5", "shift_jis", "euc-kr"];

function tryStrictDecodeCjk(enc: CjkCandidate, bytes: Uint8Array, isTruncatedSniff: boolean): string | null {
  const td = new TextDecoder(enc, { fatal: true });
  try {
    return td.decode(bytes);
  } catch {
    if (!isTruncatedSniff || bytes.length <= MAX_MULTIBYTE_CHAR_BYTES) return null;
    // Allow up to 3 trailing bytes split at the sniff window edge.
    for (let trim = 1; trim < MAX_MULTIBYTE_CHAR_BYTES; trim += 1) {
      try {
        return td.decode(bytes.subarray(0, bytes.length - trim));
      } catch {
        // try trimming one more byte
      }
    }
    return null;
  }
}

function scoreCjkCandidate(enc: CjkCandidate, bytes: Uint8Array, text: string): number {
  let score = 0;
  let nonAsciiChars = 0;
  let hangulCount = 0;
  let kanaCount = 0;
  let halfKanaCount = 0;

  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x80) continue;
    nonAsciiChars += 1;
    if (cp === 0xfffd || (cp >= 0xe000 && cp <= 0xf8ff)) {
      score -= 20;
      continue;
    }
    if ((cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe6f)) {
      score -= 5;
      continue;
    }

    if (enc === "shift_jis") {
      if ((cp >= 0x3040 && cp <= 0x309f) || (cp >= 0x30a0 && cp <= 0x30ff)) {
        score += 9;
        kanaCount += 1;
      } else if (cp >= 0xff61 && cp <= 0xff9f) {
        halfKanaCount += 1;
      } else if (cp >= 0x3000 && cp <= 0x303f) {
        score += 4;
      } else if (cp >= 0x4e00 && cp <= 0x9fff) {
        score += JP_COMMON_KANJI.has(ch) ? 4 : 1.5;
      } else {
        score -= 1;
      }
    } else if (enc === "euc-kr") {
      if (cp >= 0xac00 && cp <= 0xd7af) {
        hangulCount += 1;
        score += KR_COMMON_CHARS.has(ch) ? 8 : 1;
      } else if (cp >= 0x3130 && cp <= 0x318f) {
        hangulCount += 1;
        score += 3;
      } else if (cp >= 0x4e00 && cp <= 0x9fff) {
        score -= 3;
      } else if (cp >= 0x3000 && cp <= 0x303f) {
        score += 2;
      } else {
        score -= 1;
      }
    } else if (enc === "gb18030") {
      if (cp >= 0x3040 && cp <= 0x30ff) {
        score -= 5;
      } else if (GB_COMMON_CHARS.has(ch)) {
        score += 6;
      } else if ((cp >= 0x3000 && cp <= 0x303f) || (cp >= 0xff01 && cp <= 0xff1f)) {
        score += 4;
      } else if (cp >= 0x4e00 && cp <= 0x9fff) {
        score += 1;
      } else {
        score -= 2;
      }
    } else if (enc === "big5") {
      if (cp >= 0x3105 && cp <= 0x3129) {
        score -= 4;
      } else if (BIG5_COMMON_CHARS.has(ch)) {
        score += 6;
      } else if ((cp >= 0x3000 && cp <= 0x303f) || (cp >= 0xff01 && cp <= 0xff1f)) {
        score += 4;
      } else if (cp >= 0x4e00 && cp <= 0x9fff) {
        score += 1;
      } else {
        score -= 2;
      }
    }
  }

  if (enc === "gb18030") {
    for (let i = 0; i < bytes.length; i += 1) {
      const b = bytes[i]!;
      if (b < 0x80) continue;
      if (i + 1 < bytes.length) {
        const b2 = bytes[i + 1]!;
        if (b2 >= 0x30 && b2 <= 0x39 && i + 3 < bytes.length) {
          // 4-byte GB18030 sequence
          score += 1;
          i += 3;
          continue;
        }
        if (b >= 0xb0 && b <= 0xd7 && b2 >= 0xa1 && b2 <= 0xfe) {
          score += 2;
        } else if (b >= 0xa1 && b <= 0xa3 && b2 >= 0xa1 && b2 <= 0xfe) {
          score += 2;
        } else if (b2 < 0xa1 || b < 0xa1) {
          score -= 2.5;
        }
        i += 1;
      }
    }
  } else if (enc === "big5") {
    for (let i = 0; i < bytes.length; i += 1) {
      const b = bytes[i]!;
      if (b < 0x80) continue;
      if (i + 1 < bytes.length) {
        const b2 = bytes[i + 1]!;
        if (b >= 0xa4 && b <= 0xc6 && ((b2 >= 0x40 && b2 <= 0x7e) || (b2 >= 0xa1 && b2 <= 0xfe))) {
          score += 2;
        } else if (b >= 0xa1 && b <= 0xa3 && b2 >= 0x40 && b2 <= 0x7e) {
          score += 2;
        } else if (b >= 0xc9) {
          score -= 2;
        }
        i += 1;
      }
    }
  } else if (enc === "shift_jis") {
    score += halfKanaCount * (kanaCount > 0 ? 1 : -4);
  } else if (enc === "euc-kr") {
    if (nonAsciiChars >= 2 && hangulCount / nonAsciiChars >= 0.85) {
      score += hangulCount * 3;
    }
  }

  return score;
}

function looksLikeLatin1Text(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  let feFfCount = 0;
  let asciiPrintable = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    if (b === 0x7f || (b >= 0x80 && b <= 0x9f)) {
      // DEL and C1 control bytes are not printable ISO-8859-1 text.
      return false;
    }
    if (b === 0xfe || b === 0xff) feFfCount += 1;
    if ((b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d) {
      asciiPrintable += 1;
    }
  }
  if (asciiPrintable === 0 && feFfCount / bytes.length >= LATIN1_FE_FF_BINARY_RATIO) {
    return false;
  }
  return true;
}

/**
 * Automatically detects whether a file head is binary or text, and resolves its encoding:
 *   1. BOM (UTF-8 BOM / UTF-16LE / UTF-16BE)
 *   2. Hard binary check (NUL / disallowed C0 controls)
 *   3. Strict UTF-8
 *   4. CJK multi-byte heuristic scoring (GB18030/GBK, Big5, Shift-JIS, EUC-KR)
 *   5. Printable ISO-8859-1 (Latin-1)
 */
export function detectFileEncoding(
  head: Uint8Array,
  opts?: { isTruncatedSniff?: boolean; totalSize?: number },
): DetectedFileEncoding {
  const totalSize = opts?.totalSize;
  const isTruncatedSniff = opts?.isTruncatedSniff ?? (totalSize !== undefined ? head.length < totalSize : false);
  if (head.length === 0) {
    return { binary: false, encoding: "utf-8", bom: false };
  }

  // 1. BOM checks
  if (head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) {
    const body = head.subarray(3);
    if (hasDisallowedC0ControlBytes(body) || !isStrictUtf8(body, isTruncatedSniff)) {
      return { binary: true, encoding: "utf-8", bom: false };
    }
    return { binary: false, encoding: "utf-8-bom", bom: true };
  }

  if (
    head.length >= 4 &&
    ((head[0] === 0xff && head[1] === 0xfe && head[2] === 0x00 && head[3] === 0x00) ||
      (head[0] === 0x00 && head[1] === 0x00 && head[2] === 0xfe && head[3] === 0xff))
  ) {
    return { binary: true, encoding: "utf-8", bom: false };
  }

  if (head.length >= 2 && head[0] === 0xff && head[1] === 0xfe) {
    if (isValidUtf16WithBom(head, true, isTruncatedSniff, totalSize)) {
      return { binary: false, encoding: "utf-16le", bom: true };
    }
    return { binary: true, encoding: "utf-8", bom: false };
  }

  if (head.length >= 2 && head[0] === 0xfe && head[1] === 0xff) {
    if (isValidUtf16WithBom(head, false, isTruncatedSniff, totalSize)) {
      return { binary: false, encoding: "utf-16be", bom: true };
    }
    return { binary: true, encoding: "utf-8", bom: false };
  }

  // 2. Hard binary check (NUL or disallowed C0 control bytes)
  if (hasDisallowedC0ControlBytes(head)) {
    return { binary: true, encoding: "utf-8", bom: false };
  }

  // 3. Strict UTF-8 (also covers pure ASCII)
  if (isStrictUtf8(head, isTruncatedSniff)) {
    return { binary: false, encoding: "utf-8", bom: false };
  }

  // 4. CJK multi-byte heuristics
  let bestEnc: CjkCandidate | null = null;
  let bestScore = 0;
  for (const cand of CJK_CANDIDATES) {
    const decoded = tryStrictDecodeCjk(cand, head, isTruncatedSniff);
    if (decoded === null) continue;
    const score = scoreCjkCandidate(cand, head, decoded);
    if (score > bestScore) {
      bestScore = score;
      bestEnc = cand;
    }
  }
  if (bestEnc !== null && bestScore > 0) {
    return { binary: false, encoding: bestEnc, bom: false };
  }

  // 5. Printable ISO-8859-1 (Latin-1) fallback
  if (looksLikeLatin1Text(head)) {
    return { binary: false, encoding: "iso-8859-1", bom: false };
  }

  return { binary: true, encoding: "utf-8", bom: false };
}

/** Decodes raw bytes with the specified encoding (stripping matching BOM when `stripBom` is true). */
export function decodeBytesWithEncoding(
  bytes: Uint8Array,
  encoding: FileEncoding,
  opts?: { stripBom?: boolean },
): string {
  const stripBom = opts?.stripBom ?? true;
  let slice = bytes;

  if (encoding === "utf-8-bom" || encoding === "utf-8") {
    if (stripBom && slice.length >= 3 && slice[0] === 0xef && slice[1] === 0xbb && slice[2] === 0xbf) {
      slice = slice.subarray(3);
    }
    return new TextDecoder("utf-8", { fatal: false }).decode(slice);
  }

  if (encoding === "utf-16le") {
    if (stripBom && slice.length >= 2 && slice[0] === 0xff && slice[1] === 0xfe) {
      slice = slice.subarray(2);
    }
    const evenLen = slice.length - (slice.length % 2);
    return new TextDecoder("utf-16le", { fatal: false, ignoreBOM: true }).decode(slice.subarray(0, evenLen));
  }

  if (encoding === "utf-16be") {
    if (stripBom && slice.length >= 2 && slice[0] === 0xfe && slice[1] === 0xff) {
      slice = slice.subarray(2);
    }
    const evenLen = slice.length - (slice.length % 2);
    return new TextDecoder("utf-16be", { fatal: false, ignoreBOM: true }).decode(slice.subarray(0, evenLen));
  }

  if (encoding === "iso-8859-1") {
    // True ISO-8859-1 1:1 byte-to-code-point mapping (0x00..0xFF -> U+0000..U+00FF).
    const CHUNK = 16_384;
    if (slice.length <= CHUNK) {
      let out = "";
      for (let i = 0; i < slice.length; i += 1) {
        out += String.fromCharCode(slice[i]!);
      }
      return out;
    }
    const parts: string[] = [];
    for (let offset = 0; offset < slice.length; offset += CHUNK) {
      const end = Math.min(slice.length, offset + CHUNK);
      let chunk = "";
      for (let i = offset; i < end; i += 1) {
        chunk += String.fromCharCode(slice[i]!);
      }
      parts.push(chunk);
    }
    return parts.join("");
  }

  return new TextDecoder(encoding, { fatal: false }).decode(slice);
}

interface CjkEncodeTables {
  single?: Map<string, number>;
  twoByte: Map<string, number>;
  gb18030FourByteBmp?: Map<string, number>;
}

const cjkEncodeTableCache = new Map<CjkCandidate, CjkEncodeTables>();

function buildBatchTwoByteMap(
  encoding: CjkCandidate,
  pairBatches: Array<{ leads: number[]; trails: number[] }>,
): Map<string, number> {
  const td = new TextDecoder(encoding, { fatal: false });
  const map = new Map<string, number>();
  for (const { leads, trails } of pairBatches) {
    const totalPairs = leads.length * trails.length;
    const keys = new Uint16Array(totalPairs);
    const buf = new Uint8Array(totalPairs * 3);
    let idx = 0;
    for (let li = 0; li < leads.length; li += 1) {
      const l = leads[li]!;
      for (let ti = 0; ti < trails.length; ti += 1) {
        const t = trails[ti]!;
        keys[idx] = (l << 8) | t;
        buf[idx * 3] = l;
        buf[idx * 3 + 1] = t;
        buf[idx * 3 + 2] = 0x00;
        idx += 1;
      }
    }
    const parts = td.decode(buf).split("\u0000");
    for (let i = 0; i < totalPairs; i += 1) {
      const ch = parts[i];
      if (ch && ch.length === 1 && ch !== "\uFFFD" && !map.has(ch)) {
        map.set(ch, keys[i]!);
      }
    }
  }
  return map;
}

function byteRange(start: number, end: number): number[] {
  const out: number[] = [];
  for (let b = start; b <= end; b += 1) out.push(b);
  return out;
}

function getCjkEncodeTables(encoding: CjkCandidate): CjkEncodeTables {
  const cached = cjkEncodeTableCache.get(encoding);
  if (cached) return cached;

  let tables: CjkEncodeTables;
  if (encoding === "gb18030") {
    // Prefer standard GB2312 (0xA1..0xFE x 0xA1..0xFE) before GBK extension pairs.
    const twoByte = buildBatchTwoByteMap("gb18030", [
      { leads: byteRange(0xa1, 0xfe), trails: byteRange(0xa1, 0xfe) },
      {
        leads: byteRange(0x81, 0xfe),
        trails: [...byteRange(0x40, 0x7e), ...byteRange(0x80, 0xfe)],
      },
    ]);
    const td = new TextDecoder("gb18030", { fatal: false });
    const bmpBuf = new Uint8Array(GB18030_BMP_FOUR_BYTE_COUNT * 5);
    for (let ptr = 0; ptr < GB18030_BMP_FOUR_BYTE_COUNT; ptr += 1) {
      let rem = ptr;
      const b3 = rem % 10;
      rem = (rem - b3) / 10;
      const b2 = rem % 126;
      rem = (rem - b2) / 126;
      const b1 = rem % 10;
      rem = (rem - b1) / 10;
      const b0 = rem;
      const base = ptr * 5;
      bmpBuf[base] = b0 + 0x81;
      bmpBuf[base + 1] = b1 + 0x30;
      bmpBuf[base + 2] = b2 + 0x81;
      bmpBuf[base + 3] = b3 + 0x30;
      bmpBuf[base + 4] = 0x00;
    }
    const bmpParts = td.decode(bmpBuf).split("\u0000");
    const gb18030FourByteBmp = new Map<string, number>();
    for (let ptr = 0; ptr < GB18030_BMP_FOUR_BYTE_COUNT; ptr += 1) {
      const ch = bmpParts[ptr];
      if (ch && ch.length === 1 && ch !== "\uFFFD" && !twoByte.has(ch) && !gb18030FourByteBmp.has(ch)) {
        gb18030FourByteBmp.set(ch, ptr);
      }
    }
    tables = { twoByte, gb18030FourByteBmp };
  } else if (encoding === "big5") {
    // Prefer standard Big5 (0xA1..0xF9) before HKSCS extension range (0x81..0xA0).
    const trails = [...byteRange(0x40, 0x7e), ...byteRange(0xa1, 0xfe)];
    const twoByte = buildBatchTwoByteMap("big5", [
      { leads: byteRange(0xa1, 0xf9), trails },
      { leads: [...byteRange(0x81, 0xa0), ...byteRange(0xfa, 0xfe)], trails },
    ]);
    tables = { twoByte };
  } else if (encoding === "shift_jis") {
    const single = new Map<string, number>();
    // WHATWG Shift_JIS encoder parity with encoding_rs::SHIFT_JIS: U+00A5 -> 0x5C, U+203E -> 0x7E.
    single.set("\u00a5", 0x5c);
    single.set("\u203e", 0x7e);
    const td = new TextDecoder("shift_jis", { fatal: false });
    for (let b = 0xa1; b <= 0xdf; b += 1) {
      const ch = td.decode(new Uint8Array([b]));
      if (ch.length === 1 && ch !== "\uFFFD") single.set(ch, b);
    }
    const twoByte = buildBatchTwoByteMap("shift_jis", [
      {
        leads: [...byteRange(0x81, 0x9f), ...byteRange(0xe0, 0xfc)],
        trails: [...byteRange(0x40, 0x7e), ...byteRange(0x80, 0xfc)],
      },
    ]);
    tables = { single, twoByte };
  } else {
    // euc-kr: prefer KS X 1001 (0xA1..0xFE x 0xA1..0xFE) before extended CP949.
    const twoByte = buildBatchTwoByteMap("euc-kr", [
      { leads: byteRange(0xa1, 0xfe), trails: byteRange(0xa1, 0xfe) },
      {
        leads: byteRange(0x81, 0xfe),
        trails: [...byteRange(0x41, 0x5a), ...byteRange(0x61, 0x7a), ...byteRange(0x81, 0xfe)],
      },
    ]);
    tables = { twoByte };
  }

  cjkEncodeTableCache.set(encoding, tables);
  return tables;
}

const SHARED_UTF8_ENCODER = new TextEncoder();

/** Encodes a Unicode string into raw bytes for the requested encoding (including BOM where required). */
export function encodeTextWithEncoding(text: string, encoding: FileEncoding): Uint8Array {
  if (encoding === "utf-8") {
    return SHARED_UTF8_ENCODER.encode(text);
  }
  if (encoding === "utf-8-bom") {
    const body = SHARED_UTF8_ENCODER.encode(text);
    const out = new Uint8Array(UTF8_BOM_BYTES.length + body.length);
    out.set(UTF8_BOM_BYTES, 0);
    out.set(body, UTF8_BOM_BYTES.length);
    return out;
  }
  if (encoding === "utf-16le" || encoding === "utf-16be") {
    const littleEndian = encoding === "utf-16le";
    const out = new Uint8Array(2 + text.length * 2);
    out[0] = littleEndian ? 0xff : 0xfe;
    out[1] = littleEndian ? 0xfe : 0xff;
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      const pos = 2 + i * 2;
      if (littleEndian) {
        out[pos] = code & 0xff;
        out[pos + 1] = code >> 8;
      } else {
        out[pos] = code >> 8;
        out[pos + 1] = code & 0xff;
      }
    }
    return out;
  }
  if (encoding === "iso-8859-1") {
    const out: number[] = [];
    for (const ch of text) {
      const cp = ch.codePointAt(0)!;
      out.push(cp <= 0xff ? cp : UNMAPPABLE_FALLBACK_BYTE);
    }
    return Uint8Array.from(out);
  }

  const tables = getCjkEncodeTables(encoding);
  const out: number[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x80) {
      out.push(cp);
      continue;
    }
    if (tables.single) {
      const s = tables.single.get(ch);
      if (s !== undefined) {
        out.push(s);
        continue;
      }
    }
    const pair = tables.twoByte.get(ch);
    if (pair !== undefined) {
      out.push(pair >> 8, pair & 0xff);
      continue;
    }
    if (encoding === "gb18030") {
      if (cp >= GB18030_NON_BMP_BASE_CP) {
        let rem = cp - GB18030_NON_BMP_BASE_CP;
        const b3 = rem % 10;
        rem = (rem - b3) / 10;
        const b2 = rem % 126;
        rem = (rem - b2) / 126;
        const b1 = rem % 10;
        rem = (rem - b1) / 10;
        const b0 = rem;
        out.push(b0 + 0x90, b1 + 0x30, b2 + 0x81, b3 + 0x30);
        continue;
      }
      const ptr = tables.gb18030FourByteBmp?.get(ch);
      if (ptr !== undefined) {
        let rem = ptr;
        const b3 = rem % 10;
        rem = (rem - b3) / 10;
        const b2 = rem % 126;
        rem = (rem - b2) / 126;
        const b1 = rem % 10;
        rem = (rem - b1) / 10;
        const b0 = rem;
        out.push(b0 + 0x81, b1 + 0x30, b2 + 0x81, b3 + 0x30);
        continue;
      }
    }
    out.push(UNMAPPABLE_FALLBACK_BYTE);
  }
  return Uint8Array.from(out);
}

/** Fast byte-length estimate for client-side size limit validation before write RPC. */
export function estimateEncodedByteLength(text: string, encoding: FileEncoding): number {
  if (encoding === "utf-16le" || encoding === "utf-16be") {
    return 2 + text.length * 2;
  }
  if (encoding === "iso-8859-1") {
    let count = 0;
    for (const _ch of text) count += 1;
    return count;
  }
  if (encoding === "utf-8" || encoding === "utf-8-bom") {
    return SHARED_UTF8_ENCODER.encode(text).byteLength + (encoding === "utf-8-bom" ? UTF8_BOM_BYTES.length : 0);
  }
  return encodeTextWithEncoding(text, encoding).byteLength;
}

/** Finds the largest safe character-boundary prefix `<= limit` for a non-EOF chunk of `encoding`. */
export function cutEncodedChunkBoundary(
  buf: Uint8Array,
  limit: number,
  encoding: FileEncoding,
): number {
  const cap = Math.min(buf.length, limit);
  if (cap <= 0) return 0;

  if (encoding === "iso-8859-1") {
    return cap;
  }

  if (encoding === "utf-8" || encoding === "utf-8-bom") {
    for (let i = cap - 1; i >= Math.max(0, cap - MAX_MULTIBYTE_CHAR_BYTES); i -= 1) {
      const b = buf[i]!;
      if ((b & 0xc0) === 0x80) continue;
      const len = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
      return i + len > cap ? i : cap;
    }
    return cap;
  }

  if (encoding === "utf-16le" || encoding === "utf-16be") {
    let even = cap - (cap % 2);
    if (even < 2) return 0;
    const littleEndian = encoding === "utf-16le";
    const lastUnit = littleEndian
      ? buf[even - 2]! | (buf[even - 1]! << 8)
      : (buf[even - 2]! << 8) | buf[even - 1]!;
    if (lastUnit >= 0xd800 && lastUnit <= 0xdbff && even >= 4) {
      even -= 2;
    }
    return even;
  }

  // Forward scan for CJK MBCS (gb18030, big5, shift_jis, euc-kr)
  let pos = 0;
  while (pos < cap) {
    const b = buf[pos]!;
    if (b < 0x80) {
      pos += 1;
      continue;
    }
    if (encoding === "shift_jis" && b >= 0xa1 && b <= 0xdf) {
      pos += 1;
      continue;
    }
    if (encoding === "gb18030" && b >= 0x81 && b <= 0xfe) {
      if (pos + 1 >= cap) break;
      const b2 = buf[pos + 1]!;
      if (b2 >= 0x30 && b2 <= 0x39) {
        if (pos + 4 > cap) break;
        pos += 4;
      } else {
        pos += 2;
      }
      continue;
    }
    if (pos + 2 > cap) break;
    pos += 2;
  }
  return pos > 0 ? pos : cap;
}
