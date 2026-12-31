// Expo config plugin enforcing the unified "Atmamis" user-visible app display name
// and dual custom URL schemes (`atmamis://` + legacy `herdrpocket://`) across iOS & Android
// prebuild artifacts without altering native bundle/package identifiers (`dev.crosery.herdrpocket`).
const { AndroidConfig, withInfoPlist, withStringsXml } = require("expo/config-plugins");

const ATMAMIS_DISPLAY_NAME = "Atmamis";
const ATMAMIS_URL_SCHEMES = ["herdrpocket", "atmamis"];

function applyAtmamisIosPlist(plist) {
  const next = { ...(plist || {}) };
  next.CFBundleDisplayName = ATMAMIS_DISPLAY_NAME;

  const existingTypes = Array.isArray(next.CFBundleURLTypes) ? next.CFBundleURLTypes : [];
  const allSchemes = new Set();
  for (const entry of existingTypes) {
    if (entry && Array.isArray(entry.CFBundleURLSchemes)) {
      for (const s of entry.CFBundleURLSchemes) {
        if (typeof s === "string" && s.trim()) allSchemes.add(s.trim().toLowerCase());
      }
    }
  }
  const missing = ATMAMIS_URL_SCHEMES.filter((s) => !allSchemes.has(s));
  if (missing.length > 0) {
    if (existingTypes.length > 0 && Array.isArray(existingTypes[0].CFBundleURLSchemes)) {
      const first = existingTypes[0];
      next.CFBundleURLTypes = [
        { ...first, CFBundleURLSchemes: [...first.CFBundleURLSchemes, ...missing] },
        ...existingTypes.slice(1),
      ];
    } else {
      next.CFBundleURLTypes = [
        ...existingTypes,
        {
          CFBundleURLSchemes: [...ATMAMIS_URL_SCHEMES],
        },
      ];
    }
  }
  return next;
}

function applyAtmamisAndroidStrings(stringsXml) {
  return AndroidConfig.Strings.setStringItem(
    [{ $: { name: "app_name", translatable: "false" }, _: ATMAMIS_DISPLAY_NAME }],
    stringsXml,
  );
}

function withAtmamisBrand(config) {
  config.name = ATMAMIS_DISPLAY_NAME;
  config = withInfoPlist(config, (c) => {
    c.modResults = applyAtmamisIosPlist(c.modResults);
    return c;
  });
  config = withStringsXml(config, (c) => {
    c.modResults = applyAtmamisAndroidStrings(c.modResults);
    return c;
  });
  return config;
}

withAtmamisBrand.ATMAMIS_DISPLAY_NAME = ATMAMIS_DISPLAY_NAME;
withAtmamisBrand.ATMAMIS_URL_SCHEMES = ATMAMIS_URL_SCHEMES;
withAtmamisBrand.applyAtmamisIosPlist = applyAtmamisIosPlist;
withAtmamisBrand.applyAtmamisAndroidStrings = applyAtmamisAndroidStrings;

module.exports = withAtmamisBrand;
