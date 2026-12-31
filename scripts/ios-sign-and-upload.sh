#!/usr/bin/env bash
# Re-signs an iOS .app bundle or unsigned .ipa with an Apple Distribution certificate
# and App Store provisioning profile, verifies the signature & entitlements, and
# optionally validates or uploads the signed IPA to TestFlight via xcrun altool.
#
# Credentials are supplied purely via IOS_* environment variables (isolated from
# macOS APPLE_* notarization secrets) and wiped in an EXIT trap.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  scripts/ios-sign-and-upload.sh (--app <path/to/App.app> | --ipa <path/to/unsigned.ipa>) \
    [--out <path/to/signed.ipa>] [--upload | --validate-only]

Required environment variables (signing):
  IOS_DISTRIBUTION_P12_BASE64       Base64-encoded Apple Distribution .p12 certificate
  IOS_DISTRIBUTION_P12_PASSWORD     Export password for the .p12 certificate
  IOS_PROVISIONING_PROFILE_BASE64   Base64-encoded App Store .mobileprovision profile

Required environment variables (when --upload or --validate-only is passed):
  IOS_ASC_API_KEY                   App Store Connect API .p8 key (raw PEM or base64)
  IOS_ASC_KEY_ID                    App Store Connect API Key ID
  IOS_ASC_ISSUER_ID                 App Store Connect Issuer ID (UUID)

Optional environment variables:
  IOS_ASC_KEY_SUBJECT               Set to "user" for Individual API Keys (ApiKey_<ID>.p8)
  IOS_APP_APPLE_ID                  Numeric Apple ID of the App (uses modern altool --upload-package)
  IOS_TESTFLIGHT_WAIT               "true" to pass --wait to altool (requires IOS_APP_APPLE_ID)
  IOS_TESTFLIGHT_DISTRIBUTE         "true" (default when IOS_APP_APPLE_ID is set) to verify Apple post-upload processing, patch missing export compliance, and assign beta groups via App Store Connect API
  IOS_TESTFLIGHT_BETA_GROUPS        Optional comma-separated TestFlight beta group names or IDs to distribute to
  IOS_BUILD_NUMBER_SUFFIX           Optional monotonic numeric suffix (e.g. "<run_number>.<run_attempt>") appended to single-integer CFBundleVersion to prevent Apple 409 duplicate rejections on re-runs
EOF
}

# Normalize CFBundleShortVersionString for App Store Connect / TestFlight (ITMS-90060):
# Apple requires 1 to 3 period-separated non-negative integers (e.g. 0.3.45) with NO prerelease
# suffixes like "-beta.2" or build metadata.
normalize_ios_short_version() {
  local raw="${1:-}"
  raw="${raw#v}"
  raw="${raw#V}"
  if [[ "$raw" =~ ^([0-9]+(\.[0-9]+){0,2})([-+].*)?$ ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
    return 0
  fi
  echo "::error::Invalid CFBundleShortVersionString '$1' (cannot normalize to Apple X.Y.Z format)" >&2
  return 1
}

# Validate CFBundleVersion (must be 1 to 3 period-separated non-negative integers, e.g. 304502).
validate_ios_bundle_version() {
  local raw="${1:-}"
  if [[ "$raw" =~ ^[0-9]+(\.[0-9]+){0,2}$ ]]; then
    printf '%s' "$raw"
    return 0
  fi
  echo "::error::Invalid CFBundleVersion '$1' (Apple requires 1 to 3 period-separated integers)" >&2
  return 1
}

# Normalize CFBundleShortVersionString in an app bundle's Info.plist (and nested PlugIns/*.appex)
# before codesigning so App Store Connect accepts prerelease tags like 0.3.45-beta.2 while
# preserving the strictly monotonic CFBundleVersion (e.g. 304502).
normalize_app_bundle_versions() {
  local app_dir="$1"
  local info_plist="$app_dir/Info.plist"
  local raw_short raw_build norm_short norm_build
  raw_short=$(plutil -extract CFBundleShortVersionString raw -o - "$info_plist")
  raw_build=$(plutil -extract CFBundleVersion raw -o - "$info_plist")
  norm_short=$(normalize_ios_short_version "$raw_short")
  norm_build=$(validate_ios_bundle_version "$raw_build")

  if [ -n "${IOS_BUILD_NUMBER_SUFFIX:-}" ] && [[ "$norm_build" =~ ^[0-9]+$ ]]; then
    norm_build=$(validate_ios_bundle_version "${norm_build}.${IOS_BUILD_NUMBER_SUFFIX}")
    plutil -replace CFBundleVersion -string "$norm_build" "$info_plist"
    echo "Appended monotonic TestFlight build suffix: $raw_build -> $norm_build"
  fi

  if [ "$norm_short" != "$raw_short" ]; then
    plutil -replace CFBundleShortVersionString -string "$norm_short" "$info_plist"
    echo "Normalized CFBundleShortVersionString for App Store Connect: $raw_short -> $norm_short (CFBundleVersion=$norm_build)"
  fi

  if [ -d "$app_dir/PlugIns" ]; then
    while IFS= read -r -d '' appex; do
      local ext_plist="$appex/Info.plist"
      if [ -f "$ext_plist" ]; then
        plutil -replace CFBundleShortVersionString -string "$norm_short" "$ext_plist"
        plutil -replace CFBundleVersion -string "$norm_build" "$ext_plist"
      fi
    done < <(find "$app_dir/PlugIns" -maxdepth 1 -name "*.appex" -print0)
  fi
}

if [ "${IOS_SIGN_LIB_ONLY:-0}" = "1" ]; then
  return 0 2>/dev/null || exit 0
fi

APP_INPUT=""
IPA_INPUT=""
OUT_IPA=""
DO_UPLOAD="false"
DO_VALIDATE_ONLY="false"

while [ $# -gt 0 ]; do
  case "$1" in
    --app)
      APP_INPUT="${2:-}"
      shift 2
      ;;
    --ipa)
      IPA_INPUT="${2:-}"
      shift 2
      ;;
    --out)
      OUT_IPA="${2:-}"
      shift 2
      ;;
    --upload)
      DO_UPLOAD="true"
      shift
      ;;
    --validate-only)
      DO_VALIDATE_ONLY="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "::error::Unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [ -n "$APP_INPUT" ] && [ -n "$IPA_INPUT" ]; then
  echo "::error::Pass only one of --app or --ipa" >&2
  exit 2
fi
if [ -z "$APP_INPUT" ] && [ -z "$IPA_INPUT" ]; then
  echo "::error::Either --app or --ipa is required" >&2
  exit 2
fi
if [ "$DO_UPLOAD" = "true" ] && [ "$DO_VALIDATE_ONLY" = "true" ]; then
  echo "::error::Pass only one of --upload or --validate-only" >&2
  exit 2
fi

require_env() {
  local name="$1"
  if [ -z "${!name:-}" ]; then
    echo "::error::Missing required environment variable: $name" >&2
    exit 1
  fi
}

decode_base64_to_file() {
  local value="$1"
  local dest="$2"
  local cleaned
  cleaned=$(printf '%s' "$value" | tr -d '\r\n\t ')
  (
    umask 077
    if printf '%s' "$cleaned" | base64 --decode > "$dest" 2>/dev/null; then
      exit 0
    fi
    printf '%s' "$cleaned" | base64 -D > "$dest"
  )
  if [ ! -s "$dest" ]; then
    echo "::error::Decoded file is empty: $dest" >&2
    exit 1
  fi
}

require_env IOS_DISTRIBUTION_P12_BASE64
require_env IOS_DISTRIBUTION_P12_PASSWORD
require_env IOS_PROVISIONING_PROFILE_BASE64

if [ "$DO_UPLOAD" = "true" ] || [ "$DO_VALIDATE_ONLY" = "true" ]; then
  require_env IOS_ASC_API_KEY
  require_env IOS_ASC_KEY_ID
  require_env IOS_ASC_ISSUER_ID
fi

WORK=$(mktemp -d "${RUNNER_TEMP:-/tmp}/ios-sign-XXXXXX")
chmod 700 "$WORK"
KEYCHAIN_PATH="$WORK/ios-sign.keychain-db"
ORIG_KEYCHAINS=()

while IFS= read -r k_line; do
  k_trimmed=$(printf '%s' "$k_line" | sed 's/^[[:space:]]*"//;s/"[[:space:]]*$//')
  if [ -n "$k_trimmed" ]; then
    ORIG_KEYCHAINS+=("$k_trimmed")
  fi
done < <(security list-keychains -d user)

cleanup() {
  if [ -f "$KEYCHAIN_PATH" ]; then
    security delete-keychain "$KEYCHAIN_PATH" 2>/dev/null || true
  fi
  if [ "${#ORIG_KEYCHAINS[@]}" -gt 0 ]; then
    security list-keychains -d user -s "${ORIG_KEYCHAINS[@]}" 2>/dev/null || true
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

# 1. Import Apple Distribution certificate into an isolated temporary keychain.
P12_PATH="$WORK/dist.p12"
decode_base64_to_file "$IOS_DISTRIBUTION_P12_BASE64" "$P12_PATH"

KC_PASS=$(/usr/bin/openssl rand -hex 20)
security create-keychain -p "$KC_PASS" "$KEYCHAIN_PATH"
security set-keychain-settings -lut 21600 "$KEYCHAIN_PATH"
security unlock-keychain -p "$KC_PASS" "$KEYCHAIN_PATH"
security import "$P12_PATH" -k "$KEYCHAIN_PATH" -P "$IOS_DISTRIBUTION_P12_PASSWORD" \
  -T /usr/bin/codesign -T /usr/bin/security -f pkcs12 >/dev/null
rm -f "$P12_PATH"
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$KC_PASS" "$KEYCHAIN_PATH" >/dev/null

SEARCH_LIST=("$KEYCHAIN_PATH")
if [ "${#ORIG_KEYCHAINS[@]}" -gt 0 ]; then
  SEARCH_LIST+=("${ORIG_KEYCHAINS[@]}")
fi
security list-keychains -d user -s "${SEARCH_LIST[@]}"

SIGN_ID=$(security find-identity -v -p codesigning "$KEYCHAIN_PATH" | awk '/Apple Distribution:/ {print $2; exit}')
if [ -z "$SIGN_ID" ]; then
  echo "::error::No valid 'Apple Distribution' signing identity found in imported .p12" >&2
  security find-identity -v -p codesigning "$KEYCHAIN_PATH" >&2 || true
  exit 1
fi
SIGN_LABEL=$(security find-identity -v -p codesigning "$KEYCHAIN_PATH" | awk '/Apple Distribution:/ {sub(/^[^"]*"/, ""); sub(/"$/, ""); print; exit}')
echo "Imported signing identity: $SIGN_LABEL ($SIGN_ID)"

# 2. Decode and validate the App Store provisioning profile.
PROFILE_PATH="$WORK/appstore.mobileprovision"
PROFILE_PLIST="$WORK/profile.plist"
ENTITLEMENTS_PLIST="$WORK/entitlements.plist"
decode_base64_to_file "$IOS_PROVISIONING_PROFILE_BASE64" "$PROFILE_PATH"
security cms -D -i "$PROFILE_PATH" > "$PROFILE_PLIST"

PROFILE_NAME=$(plutil -extract Name raw -o - "$PROFILE_PLIST")
PROFILE_UUID=$(plutil -extract UUID raw -o - "$PROFILE_PLIST")
PROFILE_EXP=$(plutil -extract ExpirationDate raw -o - "$PROFILE_PLIST")
APP_ID_FULL=$(plutil -extract Entitlements.application-identifier raw -o - "$PROFILE_PLIST")
BETA_ACTIVE=$(plutil -extract Entitlements.beta-reports-active raw -o - "$PROFILE_PLIST" 2>/dev/null || echo "false")
GET_TASK_ALLOW=$(plutil -extract Entitlements.get-task-allow raw -o - "$PROFILE_PLIST" 2>/dev/null || echo "false")

if [ "$BETA_ACTIVE" != "true" ]; then
  echo "::error::Provisioning profile '$PROFILE_NAME' is missing beta-reports-active=true (must be an App Store Connect profile, not Development/Ad Hoc)" >&2
  exit 1
fi
if [ "$GET_TASK_ALLOW" != "false" ]; then
  echo "::error::Provisioning profile '$PROFILE_NAME' has get-task-allow=$GET_TASK_ALLOW (expected false for App Store distribution)" >&2
  exit 1
fi

# Verify the profile actually includes our imported Apple Distribution certificate.
CERT_MATCH="false"
CERT_IDX=0
while true; do
  CERT_B64=$(plutil -extract "DeveloperCertificates.${CERT_IDX}" raw -o - "$PROFILE_PLIST" 2>/dev/null || true)
  if [ -z "$CERT_B64" ]; then
    break
  fi
  CERT_DER="$WORK/profile-cert-${CERT_IDX}.cer"
  decode_base64_to_file "$CERT_B64" "$CERT_DER"
  PROF_SHA1=$(/usr/bin/openssl x509 -inform DER -in "$CERT_DER" -noout -fingerprint -sha1 | sed 's/^.*=//;s/://g' | tr '[:lower:]' '[:upper:]')
  if [ "$PROF_SHA1" = "$(printf '%s' "$SIGN_ID" | tr '[:lower:]' '[:upper:]')" ]; then
    CERT_MATCH="true"
    break
  fi
  CERT_IDX=$((CERT_IDX + 1))
done

if [ "$CERT_MATCH" != "true" ]; then
  echo "::error::Provisioning profile '$PROFILE_NAME' ($PROFILE_UUID) does not contain certificate $SIGN_ID" >&2
  exit 1
fi

plutil -extract Entitlements xml1 -o "$ENTITLEMENTS_PLIST" "$PROFILE_PLIST"
echo "Validated App Store profile: $PROFILE_NAME (UUID: $PROFILE_UUID, expires: $PROFILE_EXP)"

# 3. Stage the .app bundle into a clean Payload directory.
STAGE_DIR="$WORK/stage"
mkdir -p "$STAGE_DIR/Payload"

if [ -n "$APP_INPUT" ]; then
  if [ ! -d "$APP_INPUT" ]; then
    echo "::error::App bundle not found: $APP_INPUT" >&2
    exit 1
  fi
  APP_NAME=$(basename "$APP_INPUT")
  APP_DST="$STAGE_DIR/Payload/$APP_NAME"
  ditto "$APP_INPUT" "$APP_DST"
else
  if [ ! -f "$IPA_INPUT" ]; then
    echo "::error::IPA file not found: $IPA_INPUT" >&2
    exit 1
  fi
  UNZIP_DIR="$WORK/unzipped"
  mkdir -p "$UNZIP_DIR"
  unzip -oq "$IPA_INPUT" -d "$UNZIP_DIR"
  FOUND_APP=$(find "$UNZIP_DIR/Payload" -maxdepth 1 -name "*.app" | head -n 1)
  if [ -z "$FOUND_APP" ]; then
    echo "::error::No .app found inside IPA: $IPA_INPUT" >&2
    exit 1
  fi
  APP_NAME=$(basename "$FOUND_APP")
  APP_DST="$STAGE_DIR/Payload/$APP_NAME"
  ditto "$FOUND_APP" "$APP_DST"
fi

INFO_PLIST="$APP_DST/Info.plist"
normalize_app_bundle_versions "$APP_DST"
BUNDLE_ID=$(plutil -extract CFBundleIdentifier raw -o - "$INFO_PLIST")
SHORT_VERSION=$(plutil -extract CFBundleShortVersionString raw -o - "$INFO_PLIST")
BUNDLE_VERSION=$(plutil -extract CFBundleVersion raw -o - "$INFO_PLIST")

PROFILE_BUNDLE_ID="${APP_ID_FULL#*.}"
if [ "$PROFILE_BUNDLE_ID" != "*" ] && [ "$PROFILE_BUNDLE_ID" != "$BUNDLE_ID" ]; then
  echo "::error::Bundle ID mismatch: app has '$BUNDLE_ID', provisioning profile has '$APP_ID_FULL'" >&2
  exit 1
fi

# Ensure export compliance is declared so TestFlight internal builds distribute without manual portal clicks.
if ! plutil -extract ITSAppUsesNonExemptEncryption raw -o - "$INFO_PLIST" >/dev/null 2>&1; then
  plutil -replace ITSAppUsesNonExemptEncryption -bool false "$INFO_PLIST"
  echo "Set ITSAppUsesNonExemptEncryption=false in Info.plist"
fi

# Embed the App Store provisioning profile and strip any stale signatures.
cp "$PROFILE_PATH" "$APP_DST/embedded.mobileprovision"
find "$APP_DST" -name "_CodeSignature" -type d -exec rm -rf {} + 2>/dev/null || true

# 4. Sign nested binaries/frameworks inner-out, then sign the main .app bundle.
if [ -d "$APP_DST/Frameworks" ]; then
  while IFS= read -r -d '' nested; do
    codesign --force --sign "$SIGN_ID" --keychain "$KEYCHAIN_PATH" \
      --timestamp --generate-entitlement-der "$nested"
  done < <(find "$APP_DST/Frameworks" -maxdepth 1 \( -name "*.dylib" -o -name "*.framework" \) -print0)
fi

if [ -d "$APP_DST/PlugIns" ]; then
  while IFS= read -r -d '' plugin; do
    codesign --force --sign "$SIGN_ID" --keychain "$KEYCHAIN_PATH" \
      --timestamp --generate-entitlement-der "$plugin"
  done < <(find "$APP_DST/PlugIns" -maxdepth 1 -name "*.appex" -print0)
fi

codesign --force --sign "$SIGN_ID" --keychain "$KEYCHAIN_PATH" \
  --entitlements "$ENTITLEMENTS_PLIST" \
  --timestamp --generate-entitlement-der \
  "$APP_DST"

# 5. Strictly verify the signed bundle before packaging.
codesign --verify --deep --strict --verbose=2 "$APP_DST"
codesign -dvv "$APP_DST" 2>&1 | grep -q "Authority=Apple Distribution"
codesign -d --entitlements :- "$APP_DST" 2>/dev/null | grep -q "beta-reports-active"
echo "Verified signed bundle: $BUNDLE_ID v$SHORT_VERSION (build $BUNDLE_VERSION)"

SIGNED_IPA="${OUT_IPA:-$WORK/signed.ipa}"
mkdir -p "$(dirname "$SIGNED_IPA")"
(
  cd "$STAGE_DIR" || exit 1
  ditto -c -k --sequesterRsrc --keepParent Payload "$SIGNED_IPA"
)
echo "Packaged signed IPA: $SIGNED_IPA ($(wc -c < "$SIGNED_IPA" | tr -d ' ') bytes)"

# 6. Optionally validate or upload to App Store Connect / TestFlight.
UPLOAD_STATUS="signed-only"
AUTH_MODE="none"

if [ "$DO_UPLOAD" = "true" ] || [ "$DO_VALIDATE_ONLY" = "true" ]; then
  KEY_SUBJECT="${IOS_ASC_KEY_SUBJECT:-}"
  if [ "$KEY_SUBJECT" = "user" ]; then
    P8_PATH="$WORK/ApiKey_${IOS_ASC_KEY_ID}.p8"
    AUTH_MODE="individual-key (sub=user)"
  else
    P8_PATH="$WORK/AuthKey_${IOS_ASC_KEY_ID}.p8"
    AUTH_MODE="team-key"
  fi

  (
    umask 077
    if printf '%s' "$IOS_ASC_API_KEY" | grep -q "BEGIN PRIVATE KEY"; then
      printf '%s\n' "$IOS_ASC_API_KEY" > "$P8_PATH"
    else
      decode_base64_to_file "$IOS_ASC_API_KEY" "$P8_PATH"
    fi
  )

  AUTH_ARGS=(
    --api-key "$IOS_ASC_KEY_ID"
    --api-issuer "$IOS_ASC_ISSUER_ID"
    --p8-file-path "$P8_PATH"
  )
  if [ -n "$KEY_SUBJECT" ]; then
    AUTH_ARGS+=(--api-key-subject "$KEY_SUBJECT")
  fi

  if [ "$DO_VALIDATE_ONLY" = "true" ]; then
    echo "Validating IPA with App Store Connect ($AUTH_MODE)..."
    xcrun altool --validate-app -f "$SIGNED_IPA" -t ios "${AUTH_ARGS[@]}"
    UPLOAD_STATUS="validated"
  else
    ALTOOL_CMD=()
    if [ -n "${IOS_APP_APPLE_ID:-}" ]; then
      ALTOOL_CMD=(
        xcrun altool --upload-package "$SIGNED_IPA"
        -t ios
        --apple-id "$IOS_APP_APPLE_ID"
        --bundle-id "$BUNDLE_ID"
        --bundle-version "$BUNDLE_VERSION"
        --bundle-short-version-string "$SHORT_VERSION"
        "${AUTH_ARGS[@]}"
      )
      if [ "${IOS_TESTFLIGHT_WAIT:-false}" = "true" ]; then
        ALTOOL_CMD+=(--wait)
      fi
    else
      ALTOOL_CMD=(
        xcrun altool --upload-app
        -f "$SIGNED_IPA"
        -t ios
        "${AUTH_ARGS[@]}"
      )
    fi

    echo "Uploading $BUNDLE_ID v$SHORT_VERSION (build $BUNDLE_VERSION) to TestFlight ($AUTH_MODE)..."
    ATTEMPT=1
    MAX_ATTEMPTS=3
    LOG_FILE="$WORK/altool.log"
    while true; do
      if "${ALTOOL_CMD[@]}" 2>&1 | tee "$LOG_FILE"; then
        UPLOAD_STATUS="uploaded"
        break
      fi
      # Never retry hard rejections (rate limit, duplicate build, invalid auth, bundle validation).
      if grep -qE "ITMS-90382|ITMS-90189|ITMS-90062|ITMS-90060|ITMS-90059|ENTITY_ERROR\.ATTRIBUTE\.INVALID\.DUPLICATE|-19232|AuthenticationFailure|401|403|Redundant Binary Upload" "$LOG_FILE"; then
        echo "::error::App Store Connect rejected upload (non-retryable); check log above" >&2
        exit 1
      fi
      if [ "$ATTEMPT" -ge "$MAX_ATTEMPTS" ]; then
        echo "::error::TestFlight upload failed after $MAX_ATTEMPTS attempts" >&2
        exit 1
      fi
      SLEEP_SEC=$((ATTEMPT * 15))
      echo "::warning::Transient upload error (attempt $ATTEMPT/$MAX_ATTEMPTS); retrying in ${SLEEP_SEC}s..."
      sleep "$SLEEP_SEC"
      ATTEMPT=$((ATTEMPT + 1))
    done
    if [ "$UPLOAD_STATUS" = "uploaded" ] && [ -n "${IOS_APP_APPLE_ID:-}" ] && [ "${IOS_TESTFLIGHT_DISTRIBUTE:-true}" = "true" ]; then
      SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
      DISTRIBUTE_SCRIPT="$SCRIPT_DIR/ios-testflight-distribute.mjs"
      if [ -f "$DISTRIBUTE_SCRIPT" ] && command -v node >/dev/null 2>&1; then
        DIST_SUMMARY="$WORK/testflight-distribute.json"
        DIST_ARGS=(
          --p8 "$P8_PATH"
          --key-id "$IOS_ASC_KEY_ID"
          --issuer-id "$IOS_ASC_ISSUER_ID"
          --apple-id "$IOS_APP_APPLE_ID"
          --bundle-version "$BUNDLE_VERSION"
          --short-version "$SHORT_VERSION"
          --summary-out "$DIST_SUMMARY"
        )
        if [ -n "$KEY_SUBJECT" ]; then
          DIST_ARGS+=(--subject "$KEY_SUBJECT")
        fi
        if [ -n "${IOS_TESTFLIGHT_BETA_GROUPS:-}" ]; then
          DIST_ARGS+=(--beta-groups "$IOS_TESTFLIGHT_BETA_GROUPS")
        fi
        if [ -n "${VERSION:-}" ] && [ -f "$SCRIPT_DIR/../docs/releases/v${VERSION}.md" ]; then
          DIST_ARGS+=(--notes-file "$SCRIPT_DIR/../docs/releases/v${VERSION}.md")
        fi
        echo "Verifying App Store Connect processing & TestFlight distribution for build $BUNDLE_VERSION..."
        node "$DISTRIBUTE_SCRIPT" "${DIST_ARGS[@]}"
        if [ -f "$DIST_SUMMARY" ]; then
          DIST_STATE=$(node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log([s.status, s.build?.processingState||"", s.build?.internalBuildState||"", s.build?.externalBuildState||"", (s.assignedGroups||[]).join(",")].join("|"));' "$DIST_SUMMARY" 2>/dev/null || true)
          UPLOAD_STATUS="uploaded (${DIST_STATE:-verified})"
        fi
      fi
    fi
  fi
fi

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo "### iOS TestFlight signing & delivery"
    echo ""
    echo "| Field | Value |"
    echo "|---|---|"
    echo "| Bundle ID | \`$BUNDLE_ID\` |"
    echo "| Version / Build | \`$SHORT_VERSION\` / \`$BUNDLE_VERSION\` |"
    echo "| Profile | \`$PROFILE_NAME\` (\`$PROFILE_UUID\`) |"
    echo "| Certificate SHA-1 | \`$SIGN_ID\` |"
    echo "| Auth mode | \`$AUTH_MODE\` |"
    echo "| Status | \`$UPLOAD_STATUS\` |"
  } >> "$GITHUB_STEP_SUMMARY"
fi
