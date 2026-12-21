//! Unified text encoding detection, decoding, chunk-boundary cutting, and lossless transcoding
//! for local Tauri file reads and writes. Mirrors `packages/protocol/src/fileEncoding.ts`.

use encoding_rs::{EncoderResult, Encoding, BIG5, EUC_KR, GB18030, SHIFT_JIS, UTF_16BE, UTF_16LE, UTF_8};

pub const UTF8_BOM_BYTES: [u8; 3] = [0xEF, 0xBB, 0xBF];
pub const UTF16LE_BOM_BYTES: [u8; 2] = [0xFF, 0xFE];
pub const UTF16BE_BOM_BYTES: [u8; 2] = [0xFE, 0xFF];

const MIN_UTF16_BOM_TEXT_BYTES: usize = 4;
/// Max Private Use Area (PUA) glyph ratio denominator in UTF-16 BOM sniff (1/4 = 25%).
const UTF16_MAX_PUA_DENOMINATOR: usize = 4;
const MAX_MULTIBYTE_CHAR_BYTES: usize = 4;
const UNMAPPABLE_FALLBACK_BYTE: u8 = b'?';
const LATIN1_FE_FF_BINARY_RATIO: f64 = 0.8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileEncoding {
    Utf8,
    Utf8Bom,
    Gb18030,
    Big5,
    ShiftJis,
    EucKr,
    Utf16Le,
    Utf16Be,
    Iso88591,
}

impl FileEncoding {
    pub fn as_str(self) -> &'static str {
        match self {
            FileEncoding::Utf8 => "utf-8",
            FileEncoding::Utf8Bom => "utf-8-bom",
            FileEncoding::Gb18030 => "gb18030",
            FileEncoding::Big5 => "big5",
            FileEncoding::ShiftJis => "shift_jis",
            FileEncoding::EucKr => "euc-kr",
            FileEncoding::Utf16Le => "utf-16le",
            FileEncoding::Utf16Be => "utf-16be",
            FileEncoding::Iso88591 => "iso-8859-1",
        }
    }

    pub fn has_bom(self) -> bool {
        matches!(
            self,
            FileEncoding::Utf8Bom | FileEncoding::Utf16Le | FileEncoding::Utf16Be
        )
    }

    pub fn bom_len(self) -> usize {
        match self {
            FileEncoding::Utf8Bom => 3,
            FileEncoding::Utf16Le | FileEncoding::Utf16Be => 2,
            _ => 0,
        }
    }

    pub fn is_utf16(self) -> bool {
        matches!(self, FileEncoding::Utf16Le | FileEncoding::Utf16Be)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DetectedFileEncoding {
    pub binary: bool,
    pub encoding: FileEncoding,
    pub bom: bool,
}

pub fn normalize_file_encoding(raw: &str) -> Option<FileEncoding> {
    let cleaned = raw
        .trim()
        .to_ascii_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    match cleaned.as_str() {
        "utf-8" | "utf8" => Some(FileEncoding::Utf8),
        "utf-8-bom" | "utf8bom" | "utf8-bom" | "utf-8 with bom" | "utf-8-with-bom" => {
            Some(FileEncoding::Utf8Bom)
        }
        "gb18030" | "gbk" | "gb2312" | "gb_2312" | "cp936" => Some(FileEncoding::Gb18030),
        "big5" | "big5-hkscs" | "cp950" => Some(FileEncoding::Big5),
        "shift_jis" | "shift-jis" | "sjis" | "cp932" | "ms932" => Some(FileEncoding::ShiftJis),
        "euc-kr" | "euckr" | "cp949" | "ks_c_5601-1987" => Some(FileEncoding::EucKr),
        "utf-16le" | "utf16le" | "utf-16" => Some(FileEncoding::Utf16Le),
        "utf-16be" | "utf16be" => Some(FileEncoding::Utf16Be),
        "iso-8859-1" | "iso88591" | "iso8859-1" | "latin1" | "latin-1" => {
            Some(FileEncoding::Iso88591)
        }
        _ => None,
    }
}

fn is_disallowed_control_code_unit(code: u16) -> bool {
    code == 0x00 || (0x01..=0x08).contains(&code) || (0x0E..=0x1A).contains(&code) || (0x1C..=0x1F).contains(&code)
}

fn is_disallowed_utf16_bmp_code_unit(code: u16) -> bool {
    is_disallowed_control_code_unit(code)
        || (0x007F..=0x009F).contains(&code)
        || (0xFDD0..=0xFDEF).contains(&code)
        || matches!(code, 0xFFFD | 0xFFFE | 0xFFFF)
}

fn is_utf16_common_text_code_unit(code: u16) -> bool {
    matches!(code, 0x0009 | 0x000A | 0x000D)
        || (0x0020..=0x007E).contains(&code)
        || (0x00A0..=0x00FF).contains(&code)
        || (0x3000..=0x30FF).contains(&code)
        || (0x3400..=0x9FFF).contains(&code)
        || (0xAC00..=0xD7AF).contains(&code)
        || (0xFF00..=0xFFEF).contains(&code)
}

fn has_disallowed_c0_control_bytes(bytes: &[u8]) -> bool {
    bytes.iter().any(|&b| is_disallowed_control_code_unit(b as u16))
}

fn is_valid_utf16_with_bom(
    bytes: &[u8],
    little_endian: bool,
    is_truncated_sniff: bool,
    total_size: Option<u64>,
) -> bool {
    if let Some(sz) = total_size {
        if sz % 2 != 0 {
            return false;
        }
        // An exact 2-byte UTF-16 BOM file on disk is a valid empty UTF-16 text file.
        if sz == 2 && bytes.len() == 2 {
            return true;
        }
    }
    if bytes.len() < MIN_UTF16_BOM_TEXT_BYTES {
        return false;
    }
    if !is_truncated_sniff && bytes.len() % 2 != 0 {
        return false;
    }
    let body_end = bytes.len() - ((bytes.len() - 2) % 2);
    let mut i = 2usize;
    let mut total_scalars = 0usize;
    let mut pua_count = 0usize;
    let mut common_text_count = 0usize;
    while i < body_end {
        let unit = if little_endian {
            u16::from_le_bytes([bytes[i], bytes[i + 1]])
        } else {
            u16::from_be_bytes([bytes[i], bytes[i + 1]])
        };
        if (0xD800..=0xDBFF).contains(&unit) {
            if i + 2 >= body_end {
                if !is_truncated_sniff {
                    return false;
                }
                break;
            }
            let low = if little_endian {
                u16::from_le_bytes([bytes[i + 2], bytes[i + 3]])
            } else {
                u16::from_be_bytes([bytes[i + 2], bytes[i + 3]])
            };
            if !(0xDC00..=0xDFFF).contains(&low) {
                return false;
            }
            let scalar = 0x10000u32 + (((unit as u32) - 0xD800) << 10) + ((low as u32) - 0xDC00);
            if (scalar & 0xFFFF) == 0xFFFE || (scalar & 0xFFFF) == 0xFFFF {
                return false;
            }
            if scalar >= 0xF0000 {
                pua_count += 1;
            }
            total_scalars += 1;
            i += 4;
            continue;
        }
        if (0xDC00..=0xDFFF).contains(&unit) {
            return false;
        }
        if is_disallowed_utf16_bmp_code_unit(unit) {
            return false;
        }
        if (0xE000..=0xF8FF).contains(&unit) {
            pua_count += 1;
        } else if is_utf16_common_text_code_unit(unit) {
            common_text_count += 1;
        }
        total_scalars += 1;
        i += 2;
    }
    if pua_count > 0
        && (common_text_count == 0
            || pua_count.saturating_mul(UTF16_MAX_PUA_DENOMINATOR) > total_scalars)
    {
        return false;
    }
    true
}

fn is_strict_utf8(bytes: &[u8], is_truncated_sniff: bool) -> bool {
    match std::str::from_utf8(bytes) {
        Ok(_) => true,
        Err(e) => is_truncated_sniff && e.error_len().is_none(),
    }
}

const GB_COMMON_CHARS: &str = "的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行学法所民得经十三之进着等部度家电力里如水化高自二理起小物现实加量都两体制机当使点从业本去把性好应开它合还因由其些然前外天政四日那社义事平形相全表间样与关各重新线内数正心反你明看原又么利比或但质气第向道命此变条只没结解问意建月公无系军很情者最立代想已通并提直题党程展五果料象员革位入常文总次品式活设及管特件长求老头基资边流路级少图山统接知较将组见计别她手角期根论运农指几九区强放决西被干做必战先回则任取据处队南给色光门即保治北造百规热领七海口东导器压志世金增争济阶油思术极交受联什认六共权收证改清己美再采转更单风切打白教速花带安场身车例真务具万每目至达走积示议声报斗完类八离华名确才科张信马节话米整空元况今集温传土许步群广石记需段研界拉林律叫且究观越织装影算低持音众书布复容儿须际商非验连断深难近矿千周委素技备半办青省列习响约支般史感劳便团往酸历市克何除消构府称太准精值号率族维划选标写存候毛亲快效斯院查江型眼王按格养易置派层片始却专状育厂京识适属圆包火住调满县局照参红细引听该铁价严编编码测试保存文件切换缩进换行自动检测识别代码编辑语言状态栏世界";
const BIG5_COMMON_CHARS: &str = "繁體測試檔案編輯編碼識別切換支援轉換語言設定確認視窗開啟儲存顯示清單自動檢測輸入輸出處理結果時間資料系統網路連線資訊專案程式設計開發環境執行功能新增修改刪除問題狀態訊息選擇預設內容標題說明版本更新下載上傳記錄錯誤警告成功失敗完成開始結束繼續取消返回搜尋篩選排序全部項目名稱路徑大小類型日期國這為來們時會對發動過說產種面後經進著等電實兩體機當從業開還因些然點與關重新線內數正反明原麼質氣向道變條沒結解問意建無軍情最立代想已通提直題黨程展果象員革位總次設管長頭資邊流路級圖統接較組見計別手角根論運農指幾區強決戰回則任取據處給色門保治規熱領海東導器壓志增爭濟階術極交受聯認權收證改清採轉單風教帶場車務具萬達積示議聲報類離華確科張信馬節話整況集溫傳許群廣記需研界律叫究觀織裝影算持眾書復須際商驗連斷深難近礦週委素技備辦省響約史勞團歷克除消構稱準精號率族維劃選標寫候親效院查眼養置層始專狀廠識適屬圓包調滿縣照參紅細引聽鐵價嚴中文字";
const KR_COMMON_CHARS: &str = "이다는은의가을를에한하고로기사용자동감지인코딩테스트파일입니다국어글것수있없되보시간정보설정변경저장열닫삭제추가수정확인취소완료실패오류경고메시지프로그램코드문서텍목록검색결과상태모드버전업데이트연결서버클라이언트내용제목이름경로크기형식날짜대소줄행공백탭바꾸찾만들다른새고침다운로드출력리또만때문위해통관등에서으까부터처럼다함께모두시바매우많적큰작좋나쁜같안녕세요사합반갑습됩였했된할해적화성계체제품서비스환경기능문제해결방법사람세상작끝중간앞뒤위아래왼오른쪽번호단계항값키데이터레타객배함수변상클래스모듈패키지라브러리프레임워크아키텍처디자인개발운영관리분석평가점검확장지원호환보안권인증로그션토큰계정생성조회갱신전송수신응답요청처리대기진행중단재시도복구백업림창메뉴버튼란선택제동기비병렬순차캐시메모리디스크네트워크포트주소도메인브라우저에디터터미널콘솔셸명령인수옵션플래그칙패턴식괄호따옴표쉼마침물음느낌";
const JP_COMMON_KANJI: &str = "日本語文字自動判別設定漢字変換作成表示更新削除編集保存確認完了画面入力出力処理結果時間場所方法問題管理利用可能必要情報開発環境実行機能追加変更検索選択開閉行頭尾縮退";

const CJK_CANDIDATES: [FileEncoding; 4] = [
    FileEncoding::Gb18030,
    FileEncoding::Big5,
    FileEncoding::ShiftJis,
    FileEncoding::EucKr,
];

fn encoding_rs_for(enc: FileEncoding) -> &'static Encoding {
    match enc {
        FileEncoding::Utf8 | FileEncoding::Utf8Bom => UTF_8,
        FileEncoding::Gb18030 => GB18030,
        FileEncoding::Big5 => BIG5,
        FileEncoding::ShiftJis => SHIFT_JIS,
        FileEncoding::EucKr => EUC_KR,
        FileEncoding::Utf16Le => UTF_16LE,
        FileEncoding::Utf16Be => UTF_16BE,
        FileEncoding::Iso88591 => UTF_8,
    }
}

fn try_strict_decode_cjk(enc: FileEncoding, bytes: &[u8], is_truncated_sniff: bool) -> Option<String> {
    let rs_enc = encoding_rs_for(enc);
    let (cow, had_errors) = rs_enc.decode_without_bom_handling(bytes);
    if !had_errors {
        return Some(cow.into_owned());
    }
    if !is_truncated_sniff || bytes.len() <= MAX_MULTIBYTE_CHAR_BYTES {
        return None;
    }
    for trim in 1..MAX_MULTIBYTE_CHAR_BYTES {
        let (sub_cow, sub_err) = rs_enc.decode_without_bom_handling(&bytes[..bytes.len() - trim]);
        if !sub_err {
            return Some(sub_cow.into_owned());
        }
    }
    None
}

fn score_cjk_candidate(enc: FileEncoding, bytes: &[u8], text: &str) -> f64 {
    let mut score = 0.0f64;
    let mut non_ascii_chars = 0usize;
    let mut hangul_count = 0usize;
    let mut kana_count = 0usize;
    let mut half_kana_count = 0usize;

    for ch in text.chars() {
        let cp = ch as u32;
        if cp < 0x80 {
            continue;
        }
        non_ascii_chars += 1;
        if cp == 0xFFFD || (0xE000..=0xF8FF).contains(&cp) {
            score -= 20.0;
            continue;
        }
        if (0xF900..=0xFAFF).contains(&cp) || (0xFE30..=0xFE6F).contains(&cp) {
            score -= 5.0;
            continue;
        }

        match enc {
            FileEncoding::ShiftJis => {
                if (0x3040..=0x309F).contains(&cp) || (0x30A0..=0x30FF).contains(&cp) {
                    score += 9.0;
                    kana_count += 1;
                } else if (0xFF61..=0xFF9F).contains(&cp) {
                    half_kana_count += 1;
                } else if (0x3000..=0x303F).contains(&cp) {
                    score += 4.0;
                } else if (0x4E00..=0x9FFF).contains(&cp) {
                    score += if JP_COMMON_KANJI.contains(ch) { 4.0 } else { 1.5 };
                } else {
                    score -= 1.0;
                }
            }
            FileEncoding::EucKr => {
                if (0xAC00..=0xD7AF).contains(&cp) {
                    hangul_count += 1;
                    score += if KR_COMMON_CHARS.contains(ch) { 8.0 } else { 1.0 };
                } else if (0x3130..=0x318F).contains(&cp) {
                    hangul_count += 1;
                    score += 3.0;
                } else if (0x4E00..=0x9FFF).contains(&cp) {
                    score -= 3.0;
                } else if (0x3000..=0x303F).contains(&cp) {
                    score += 2.0;
                } else {
                    score -= 1.0;
                }
            }
            FileEncoding::Gb18030 => {
                if (0x3040..=0x30FF).contains(&cp) {
                    score -= 5.0;
                } else if GB_COMMON_CHARS.contains(ch) {
                    score += 6.0;
                } else if (0x3000..=0x303F).contains(&cp) || (0xFF01..=0xFF1F).contains(&cp) {
                    score += 4.0;
                } else if (0x4E00..=0x9FFF).contains(&cp) {
                    score += 1.0;
                } else {
                    score -= 2.0;
                }
            }
            FileEncoding::Big5 => {
                if (0x3105..=0x3129).contains(&cp) {
                    score -= 4.0;
                } else if BIG5_COMMON_CHARS.contains(ch) {
                    score += 6.0;
                } else if (0x3000..=0x303F).contains(&cp) || (0xFF01..=0xFF1F).contains(&cp) {
                    score += 4.0;
                } else if (0x4E00..=0x9FFF).contains(&cp) {
                    score += 1.0;
                } else {
                    score -= 2.0;
                }
            }
            _ => {}
        }
    }

    match enc {
        FileEncoding::Gb18030 => {
            let mut i = 0usize;
            while i < bytes.len() {
                let b = bytes[i];
                if b < 0x80 {
                    i += 1;
                    continue;
                }
                if i + 1 < bytes.len() {
                    let b2 = bytes[i + 1];
                    if (0x30..=0x39).contains(&b2) && i + 3 < bytes.len() {
                        score += 1.0;
                        i += 4;
                        continue;
                    }
                    if (0xB0..=0xD7).contains(&b) && (0xA1..=0xFE).contains(&b2) {
                        score += 2.0;
                    } else if (0xA1..=0xA3).contains(&b) && (0xA1..=0xFE).contains(&b2) {
                        score += 2.0;
                    } else if b2 < 0xA1 || b < 0xA1 {
                        score -= 2.5;
                    }
                    i += 2;
                } else {
                    i += 1;
                }
            }
        }
        FileEncoding::Big5 => {
            let mut i = 0usize;
            while i < bytes.len() {
                let b = bytes[i];
                if b < 0x80 {
                    i += 1;
                    continue;
                }
                if i + 1 < bytes.len() {
                    let b2 = bytes[i + 1];
                    if (0xA4..=0xC6).contains(&b)
                        && ((0x40..=0x7E).contains(&b2) || (0xA1..=0xFE).contains(&b2))
                    {
                        score += 2.0;
                    } else if (0xA1..=0xA3).contains(&b) && (0x40..=0x7E).contains(&b2) {
                        score += 2.0;
                    } else if b >= 0xC9 {
                        score -= 2.0;
                    }
                    i += 2;
                } else {
                    i += 1;
                }
            }
        }
        FileEncoding::ShiftJis => {
            score += (half_kana_count as f64) * if kana_count > 0 { 1.0 } else { -4.0 };
        }
        FileEncoding::EucKr => {
            if non_ascii_chars >= 2 && (hangul_count as f64 / non_ascii_chars as f64) >= 0.85 {
                score += (hangul_count as f64) * 3.0;
            }
        }
        _ => {}
    }

    score
}

fn looks_like_latin1_text(bytes: &[u8]) -> bool {
    if bytes.is_empty() {
        return false;
    }
    let mut fe_ff_count = 0usize;
    let mut ascii_printable = 0usize;
    for &b in bytes {
        if b == 0x7F || (0x80..=0x9F).contains(&b) {
            return false;
        }
        if b == 0xFE || b == 0xFF {
            fe_ff_count += 1;
        }
        if (0x20..=0x7E).contains(&b) || matches!(b, 0x09 | 0x0A | 0x0D) {
            ascii_printable += 1;
        }
    }
    if ascii_printable == 0 && (fe_ff_count as f64 / bytes.len() as f64) >= LATIN1_FE_FF_BINARY_RATIO {
        return false;
    }
    true
}

pub fn detect_file_encoding(head: &[u8], is_truncated_sniff: bool) -> DetectedFileEncoding {
    detect_file_encoding_with_size(head, is_truncated_sniff, None)
}

pub fn detect_file_encoding_with_size(
    head: &[u8],
    is_truncated_sniff: bool,
    total_size: Option<u64>,
) -> DetectedFileEncoding {
    if head.is_empty() {
        return DetectedFileEncoding {
            binary: false,
            encoding: FileEncoding::Utf8,
            bom: false,
        };
    }

    // 1. BOM checks
    if head.starts_with(&UTF8_BOM_BYTES) {
        let body = &head[3..];
        if has_disallowed_c0_control_bytes(body) || !is_strict_utf8(body, is_truncated_sniff) {
            return DetectedFileEncoding {
                binary: true,
                encoding: FileEncoding::Utf8,
                bom: false,
            };
        }
        return DetectedFileEncoding {
            binary: false,
            encoding: FileEncoding::Utf8Bom,
            bom: true,
        };
    }

    if head.len() >= 4
        && (head.starts_with(&[0xFF, 0xFE, 0x00, 0x00]) || head.starts_with(&[0x00, 0x00, 0xFE, 0xFF]))
    {
        return DetectedFileEncoding {
            binary: true,
            encoding: FileEncoding::Utf8,
            bom: false,
        };
    }

    if head.starts_with(&UTF16LE_BOM_BYTES) {
        if is_valid_utf16_with_bom(head, true, is_truncated_sniff, total_size) {
            return DetectedFileEncoding {
                binary: false,
                encoding: FileEncoding::Utf16Le,
                bom: true,
            };
        }
        return DetectedFileEncoding {
            binary: true,
            encoding: FileEncoding::Utf8,
            bom: false,
        };
    }

    if head.starts_with(&UTF16BE_BOM_BYTES) {
        if is_valid_utf16_with_bom(head, false, is_truncated_sniff, total_size) {
            return DetectedFileEncoding {
                binary: false,
                encoding: FileEncoding::Utf16Be,
                bom: true,
            };
        }
        return DetectedFileEncoding {
            binary: true,
            encoding: FileEncoding::Utf8,
            bom: false,
        };
    }

    // 2. Hard binary pre-check
    if has_disallowed_c0_control_bytes(head) {
        return DetectedFileEncoding {
            binary: true,
            encoding: FileEncoding::Utf8,
            bom: false,
        };
    }

    // 3. Strict UTF-8
    if is_strict_utf8(head, is_truncated_sniff) {
        return DetectedFileEncoding {
            binary: false,
            encoding: FileEncoding::Utf8,
            bom: false,
        };
    }

    // 4. CJK multi-byte heuristics
    let mut best: Option<(FileEncoding, f64)> = None;
    for cand in CJK_CANDIDATES {
        if let Some(decoded) = try_strict_decode_cjk(cand, head, is_truncated_sniff) {
            let score = score_cjk_candidate(cand, head, &decoded);
            if score > 0.0 && best.map_or(true, |(_, bs)| score > bs) {
                best = Some((cand, score));
            }
        }
    }
    if let Some((enc, _)) = best {
        return DetectedFileEncoding {
            binary: false,
            encoding: enc,
            bom: false,
        };
    }

    // 5. Printable ISO-8859-1 fallback
    if looks_like_latin1_text(head) {
        return DetectedFileEncoding {
            binary: false,
            encoding: FileEncoding::Iso88591,
            bom: false,
        };
    }

    DetectedFileEncoding {
        binary: true,
        encoding: FileEncoding::Utf8,
        bom: false,
    }
}

pub fn decode_bytes_with_encoding(bytes: &[u8], encoding: FileEncoding, strip_bom: bool) -> String {
    match encoding {
        FileEncoding::Utf8 | FileEncoding::Utf8Bom => {
            let slice = if strip_bom && bytes.starts_with(&UTF8_BOM_BYTES) {
                &bytes[3..]
            } else {
                bytes
            };
            String::from_utf8_lossy(slice).into_owned()
        }
        FileEncoding::Utf16Le => {
            let slice = if strip_bom && bytes.starts_with(&UTF16LE_BOM_BYTES) {
                &bytes[2..]
            } else {
                bytes
            };
            let even_len = slice.len() - (slice.len() % 2);
            let (cow, _) = UTF_16LE.decode_without_bom_handling(&slice[..even_len]);
            cow.into_owned()
        }
        FileEncoding::Utf16Be => {
            let slice = if strip_bom && bytes.starts_with(&UTF16BE_BOM_BYTES) {
                &bytes[2..]
            } else {
                bytes
            };
            let even_len = slice.len() - (slice.len() % 2);
            let (cow, _) = UTF_16BE.decode_without_bom_handling(&slice[..even_len]);
            cow.into_owned()
        }
        FileEncoding::Iso88591 => bytes.iter().map(|&b| char::from(b)).collect(),
        FileEncoding::Gb18030 | FileEncoding::Big5 | FileEncoding::ShiftJis | FileEncoding::EucKr => {
            let (cow, _) = encoding_rs_for(encoding).decode_without_bom_handling(bytes);
            cow.into_owned()
        }
    }
}

fn encode_with_rs_question_fallback(text: &str, rs_enc: &'static Encoding) -> Vec<u8> {
    let mut encoder = rs_enc.new_encoder();
    let mut out = Vec::with_capacity(text.len().saturating_mul(2).max(16));
    let mut scratch = vec![0u8; 4096];
    let mut remaining = text;

    loop {
        let (result, read, written) =
            encoder.encode_from_utf8_without_replacement(remaining, &mut scratch, true);
        out.extend_from_slice(&scratch[..written]);
        remaining = &remaining[read..];
        match result {
            EncoderResult::InputEmpty => break,
            EncoderResult::OutputFull => continue,
            EncoderResult::Unmappable(_) => {
                out.push(UNMAPPABLE_FALLBACK_BYTE);
            }
        }
    }
    out
}

pub fn encode_text_with_encoding(text: &str, encoding: FileEncoding) -> Vec<u8> {
    match encoding {
        FileEncoding::Utf8 => text.as_bytes().to_vec(),
        FileEncoding::Utf8Bom => {
            let mut out = Vec::with_capacity(UTF8_BOM_BYTES.len() + text.len());
            out.extend_from_slice(&UTF8_BOM_BYTES);
            out.extend_from_slice(text.as_bytes());
            out
        }
        FileEncoding::Utf16Le => {
            let mut out = Vec::with_capacity(UTF16LE_BOM_BYTES.len() + text.len() * 2);
            out.extend_from_slice(&UTF16LE_BOM_BYTES);
            for unit in text.encode_utf16() {
                out.extend_from_slice(&unit.to_le_bytes());
            }
            out
        }
        FileEncoding::Utf16Be => {
            let mut out = Vec::with_capacity(UTF16BE_BOM_BYTES.len() + text.len() * 2);
            out.extend_from_slice(&UTF16BE_BOM_BYTES);
            for unit in text.encode_utf16() {
                out.extend_from_slice(&unit.to_be_bytes());
            }
            out
        }
        FileEncoding::Iso88591 => text
            .chars()
            .map(|ch| {
                let cp = ch as u32;
                if cp <= 0xFF {
                    cp as u8
                } else {
                    UNMAPPABLE_FALLBACK_BYTE
                }
            })
            .collect(),
        FileEncoding::Gb18030 | FileEncoding::Big5 | FileEncoding::ShiftJis | FileEncoding::EucKr => {
            encode_with_rs_question_fallback(text, encoding_rs_for(encoding))
        }
    }
}

pub fn cut_encoded_chunk_boundary(buf: &[u8], limit: usize, encoding: FileEncoding) -> usize {
    let cap = buf.len().min(limit);
    if cap == 0 {
        return 0;
    }

    match encoding {
        FileEncoding::Iso88591 => cap,
        FileEncoding::Utf8 | FileEncoding::Utf8Bom => {
            let floor = cap.saturating_sub(MAX_MULTIBYTE_CHAR_BYTES);
            let mut i = cap;
            while i > floor {
                i -= 1;
                let b = buf[i];
                if (b & 0xC0) == 0x80 {
                    continue;
                }
                let char_len = if b >= 0xF0 {
                    4
                } else if b >= 0xE0 {
                    3
                } else if b >= 0xC0 {
                    2
                } else {
                    1
                };
                return if i + char_len > cap { i } else { cap };
            }
            cap
        }
        FileEncoding::Utf16Le | FileEncoding::Utf16Be => {
            let mut even = cap - (cap % 2);
            if even < 2 {
                return 0;
            }
            let last_unit = if encoding == FileEncoding::Utf16Le {
                u16::from_le_bytes([buf[even - 2], buf[even - 1]])
            } else {
                u16::from_be_bytes([buf[even - 2], buf[even - 1]])
            };
            if (0xD800..=0xDBFF).contains(&last_unit) && even >= 4 {
                even -= 2;
            }
            even
        }
        FileEncoding::Gb18030 | FileEncoding::Big5 | FileEncoding::ShiftJis | FileEncoding::EucKr => {
            let mut pos = 0usize;
            while pos < cap {
                let b = buf[pos];
                if b < 0x80 {
                    pos += 1;
                    continue;
                }
                if encoding == FileEncoding::ShiftJis && (0xA1..=0xDF).contains(&b) {
                    pos += 1;
                    continue;
                }
                if encoding == FileEncoding::Gb18030 && (0x81..=0xFE).contains(&b) {
                    if pos + 1 >= cap {
                        break;
                    }
                    let b2 = buf[pos + 1];
                    if (0x30..=0x39).contains(&b2) {
                        if pos + 4 > cap {
                            break;
                        }
                        pos += 4;
                    } else {
                        pos += 2;
                    }
                    continue;
                }
                if pos + 2 > cap {
                    break;
                }
                pos += 2;
            }
            if pos > 0 { pos } else { cap }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_and_roundtrips_all_nine_encodings() {
        let cases: &[(FileEncoding, bool, &str)] = &[
            (FileEncoding::Utf8, false, "export const x = '你好 UTF-8';\n"),
            (FileEncoding::Utf8Bom, true, "export const x = '你好 UTF-8 BOM';\n"),
            (
                FileEncoding::Gb18030,
                false,
                "// 编码自动识别与无损保存\n你好世界，这是简体中文 GB18030 测试。\n",
            ),
            (
                FileEncoding::Big5,
                false,
                "// 編輯器狀態列支援切換編碼\n繁體中文測試檔案，支援自動識別與儲存。\n",
            ),
            (
                FileEncoding::ShiftJis,
                false,
                "// 日本語コメント\n日本語のテストファイルです。文字コード自動判別。\n",
            ),
            (
                FileEncoding::EucKr,
                false,
                "// 한국어 주석\n한국어 인코딩 자동 감지 테스트 파일입니다.\n",
            ),
            (FileEncoding::Utf16Le, true, "UTF-16 LE 中文与 emoji 🚀\r\n第二行\r\n"),
            (FileEncoding::Utf16Be, true, "UTF-16 BE 中文与 emoji 🎉\n第二行\n"),
            (FileEncoding::Iso88591, false, "café résumé naïve über Straße\n"),
        ];

        for &(enc, bom, sample) in cases {
            let encoded = encode_text_with_encoding(sample, enc);
            let detected = detect_file_encoding(&encoded, false);
            assert!(!detected.binary, "expected text for {:?}", enc);
            assert_eq!(detected.encoding, enc, "encoding mismatch for {:?}", enc);
            assert_eq!(detected.bom, bom, "bom mismatch for {:?}", enc);
            let decoded = decode_bytes_with_encoding(&encoded, enc, true);
            assert_eq!(decoded, sample, "roundtrip mismatch for {:?}", enc);
        }
    }

    #[test]
    fn rejects_binary_and_malformed_bom_payloads() {
        let binaries: &[&[u8]] = &[
            &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D],
            b"SQLite format 3\0\x10\x00\x01\x01\x00\x40\x20\x20",
            &[0xFF, 0xFE],
            &[0xFF, 0xFE, 0x41],
            &[0xFF, 0xFE, 0xFD],
            &[0xFF, 0xFE, 0xDE, 0xAD, 0xBE, 0xEF],
            &[0xFE, 0xFF, 0xDE, 0xAD, 0xBE, 0xEF],
            &[0xFF, 0xFE, 0xFF, 0xFF],
            &[0xFF, 0xFE, 0xFE, 0xFF],
            &[0xFF, 0xFE, 0xD0, 0xFD],
            &[0xFF, 0xFE, 0x7F, 0x00],
            &[0xFF, 0xFE, 0x85, 0x00],
            &[0xFF, 0xFE, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00],
            &[0x41, 0x00, 0x42, 0x43],
            &[0x80, 0x85, 0x90, 0x9F],
        ];
        for bytes in binaries {
            assert!(
                detect_file_encoding(bytes, false).binary,
                "expected binary detection for {:02X?}",
                bytes
            );
        }

        // Exact 2-byte UTF-16 BOM empty file on disk is accepted when total_size == Some(2)
        let empty_le = detect_file_encoding_with_size(&UTF16LE_BOM_BYTES, false, Some(2));
        assert!(!empty_le.binary && empty_le.encoding == FileEncoding::Utf16Le && empty_le.bom);
        let empty_be = detect_file_encoding_with_size(&UTF16BE_BOM_BYTES, false, Some(2));
        assert!(!empty_be.binary && empty_be.encoding == FileEncoding::Utf16Be && empty_be.bom);

        // > 8 KiB odd-length UTF-16 BOM file MUST be rejected as binary
        let mut odd_head = vec![0xFFu8, 0xFEu8];
        for _ in 0..4095 {
            odd_head.extend_from_slice(&[b'A', 0x00]);
        }
        assert!(detect_file_encoding_with_size(&odd_head, true, Some(8193)).binary);

        // Legitimate UTF-16 text containing Powerline / Nerd Font PUA glyphs (U+E0B0, U+F8FF) MUST pass roundtrip
        for enc in [FileEncoding::Utf16Le, FileEncoding::Utf16Be] {
            let pua_text = "prompt \u{E0B0} branch main \u{F8FF} ok\n";
            let encoded = encode_text_with_encoding(pua_text, enc);
            let det = detect_file_encoding_with_size(&encoded, false, Some(encoded.len() as u64));
            assert!(
                !det.binary && det.encoding == enc && det.bom,
                "valid UTF-16 text with PUA icons must not be misclassified as binary for {:?}",
                enc
            );
            assert_eq!(decode_bytes_with_encoding(&encoded, enc, true), pua_text);
        }

        // Pure PUA / high-PUA-ratio forged UTF-16 payload MUST still be rejected as binary
        let pure_pua = encode_text_with_encoding("\u{E0B0}\u{F8FF}", FileEncoding::Utf16Le);
        assert!(detect_file_encoding_with_size(&pure_pua, false, Some(pure_pua.len() as u64)).binary);

        // Shift-JIS U+00A5 parity -> 0x5C
        assert_eq!(
            encode_text_with_encoding("\u{00A5}100", FileEncoding::ShiftJis),
            vec![0x5C, b'1', b'0', b'0']
        );
    }

    #[test]
    fn normalizes_aliases_and_rejects_unknown_encodings() {
        assert_eq!(normalize_file_encoding("GBK"), Some(FileEncoding::Gb18030));
        assert_eq!(normalize_file_encoding("UTF-8 with BOM"), Some(FileEncoding::Utf8Bom));
        assert_eq!(normalize_file_encoding("sjis"), Some(FileEncoding::ShiftJis));
        assert_eq!(normalize_file_encoding("latin1"), Some(FileEncoding::Iso88591));
        assert_eq!(normalize_file_encoding("utf-32"), None);
        assert_eq!(normalize_file_encoding(""), None);
        assert_eq!(normalize_file_encoding("bogus-encoding"), None);
    }
}
