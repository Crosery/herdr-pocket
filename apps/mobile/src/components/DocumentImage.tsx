import { memo, useCallback, useEffect, useState } from "react";
import { Image, Pressable, useWindowDimensions, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { Agent } from "@herdr-pocket/protocol";
import { embeddedImageTarget, imageReadKey, resolveDocumentLink } from "../lib/documentMedia";
import type { ParsedFileTarget } from "../lib/fileLinks";
import { isMobileImagePath } from "../lib/filePreview";
import { markdownImageKind } from "../lib/markdownImages";
import { loadCachedMobileThumbnail, MOBILE_THUMB_DEFAULT_MAX_PX, MOBILE_THUMB_RPC_TIMEOUT_MS } from "../lib/mediaReadQueue";
import { call } from "../lib/relay";
import { isPseudoMediaPath } from "../lib/videoAttachments";
import { usePalette } from "../theme/theme";
import { radius, space } from "../theme/tokens";
import { PocketSpinner } from "./pocket";

interface DocumentHost { deviceId: string; key: string; cwd?: Agent["cwd"] }

async function fetchThumbnail(host: DocumentHost, path: string, signal?: AbortSignal) {
  if (signal?.aborted) return null;
  const req = loadCachedMobileThumbnail({
    deviceId: host.deviceId,
    // A relative link can refer to different files for two sessions on one computer.
    path: imageReadKey(host.cwd ?? "", host.key, path),
    fetcher: () => call(host.deviceId, "files.read", {
      agent: host.key, path, thumbnail: true, thumbMaxPx: MOBILE_THUMB_DEFAULT_MAX_PX,
    }, MOBILE_THUMB_RPC_TIMEOUT_MS),
  });
  signal?.addEventListener("abort", req.cancel, { once: true });
  try {
    const uri = await req.promise;
    return !signal?.aborted && uri && markdownImageKind(uri) === "raster" ? uri : null;
  } finally {
    signal?.removeEventListener("abort", req.cancel);
  }
}

export function useHtmlImageResolver({ deviceId, key, cwd }: DocumentHost, directory: string) {
  return useCallback(async (src: string, signal?: AbortSignal) => {
    const target = embeddedImageTarget(src, directory, cwd);
    return target ? fetchThumbnail({ deviceId, key, cwd }, target.path, signal) : null;
  }, [deviceId, key, cwd, directory]);
}

interface ImageProps {
  host: DocumentHost;
  src: string;
  alt: string;
  directory?: string;
  openFile: (target: ParsedFileTarget) => void;
  openImage: (uri: string, name: string) => void;
}

/** Mount by source and host, so recycled rows cannot display a previous agent's thumbnail. */
export const DocumentImage = memo(function DocumentImage({ host, src, alt, directory, openFile, openImage }: ImageProps) {
  const p = usePalette();
  const { height } = useWindowDimensions();
  const kind = markdownImageKind(src);
  const file = kind === "local" ? resolveDocumentLink(src, directory) : null;
  const ref = directory === undefined ? file : embeddedImageTarget(src, directory, host.cwd);
  const path = ref && isMobileImagePath(ref.path) && !isPseudoMediaPath(ref.path) ? ref.path : null;
  const name = alt || file?.displayName || "图片";
  const [uri, setUri] = useState<string | null>(kind === "network" || kind === "raster" ? src : null);
  const [failed, setFailed] = useState(false);
  const [ratio, setRatio] = useState<number | null>(null);
  const { deviceId, key, cwd } = host;
  useEffect(() => {
    if (!path) return;
    const ctrl = new AbortController();
    void fetchThumbnail({ deviceId, key, cwd }, path, ctrl.signal).then((value) => {
      if (!ctrl.signal.aborted) {
        if (value) setUri(value);
        else setFailed(true);
      }
    }).catch(() => { if (!ctrl.signal.aborted) setFailed(true); });
    return () => ctrl.abort();
  }, [deviceId, key, cwd, path]);
  const unavailable = failed || (!uri && !path);
  return (
    <Pressable
      accessibilityRole="button" accessibilityLabel={`查看图片 ${name}`} disabled={!file && !uri}
      onPress={() => { if (file) openFile(file); else if (uri) openImage(uri, name); }}
      style={({ pressed }) => ({ width: "100%", maxHeight: height / 2, minHeight: 48,
        borderRadius: radius.sm, overflow: "hidden", backgroundColor: p.surface2,
        alignItems: "center", justifyContent: "center", opacity: pressed ? 0.8 : 1 })}
    >
      {unavailable ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, padding: space.sm }}>
          <MaterialCommunityIcons name="image-outline" size={18} color={p.muted} />
          <Text numberOfLines={2} style={{ flexShrink: 1, color: p.accentText }}>{name}</Text>
        </View>
      ) : uri ? (
        <Image source={{ uri }} resizeMode="contain" style={{ width: "100%", maxHeight: height / 2, aspectRatio: ratio ?? 2 }}
          onLoad={({ nativeEvent: { source } }) => { if (source.width && source.height) setRatio(source.width / source.height); }}
          onError={() => setFailed(true)} />
      ) : <PocketSpinner />}
    </Pressable>
  );
});
