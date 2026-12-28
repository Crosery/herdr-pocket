import { useCallback, useState, type ReactNode } from "react";
import { useSettings } from "../lib/store";
import { MarkdownWebContext, openMarkdownWebUrl } from "./MarkdownWebLinks";
import { PocketDialog } from "./pocket";

/** Optional, device-local confirmation; no extra gesture or list subscription by default. */
export function BrowserLinkBoundary({ children }: { children: ReactNode }) {
  const ask = useSettings(s => s.confirmBrowserLinks);
  const [url, setUrl] = useState<string | null>(null);
  const confirm = useCallback((href: string) => {
    setUrl(href);
    return false;
  }, []);
  return (
    <MarkdownWebContext.Provider value={ask ? confirm : undefined}>
      {children}
      {url ? (
        <PocketDialog
          visible title="在浏览器中打开？" body={url} scroll
          onDismiss={() => setUrl(null)}
          actions={[
            { label: "取消", tone: "ghost", onPress: () => setUrl(null) },
            { label: "打开链接", onPress: () => { setUrl(null); openMarkdownWebUrl(url); } },
          ]}
        />
      ) : null}
    </MarkdownWebContext.Provider>
  );
}
