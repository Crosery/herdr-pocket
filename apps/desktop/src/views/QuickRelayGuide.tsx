import { useState } from "react";
import { Check, Copy, ExternalLink } from "lucide-react";
import { PocketButton, PocketModal, useToast } from "../components/PocketUI";
import { copyToClipboard, detectPlatform, openExternalUrl } from "../lib/bridge";
import { quickRelaySetup } from "../lib/quickRelaySetup";

export function QuickRelayGuide({ onContinue }: { onContinue: () => void }) {
  const setup = quickRelaySetup(detectPlatform());
  const [showCommands, setShowCommands] = useState(false);
  const [copied, setCopied] = useState(false);
  const toast = useToast();
  async function copy() {
    const ok = await copyToClipboard(setup.command).catch(() => false);
    setCopied(ok);
    if (!ok) toast("请展开命令，手动复制到终端。", true);
  }

  return (
    <section className="wf-quick" data-testid="onboarding-quick-setup" aria-label="自建中转">
      <h2 className="wf-title">启动 Cloudflare Tunnel</h2>
      <p>{setup.requirement} 在 {setup.terminal} 中以普通用户运行复制的命令。</p>
      <p>这是临时公网地址，重启后地址会变。</p>
      <div className="wf-actions">
        <PocketButton size="lg" variant="primary" data-testid="onboarding-quick-copy" onClick={() => void copy()}>
          {copied ? <Check size={15} /> : <Copy size={15} />}
          {copied ? "已复制，去终端运行" : "复制初始化命令"}
        </PocketButton>
        <PocketButton variant="ghost" className="wf-text-btn" data-testid="onboarding-commands" onClick={() => setShowCommands(true)}>
          查看命令与停止方式
        </PocketButton>
      </div>
      <PocketModal open={showCommands} onOpenChange={setShowCommands} title="初始化命令" className="wf-command-list">
        <div className="wf-quick">
          <h3>首次启动</h3>
          <pre tabIndex={0}>{setup.command}</pre>
          <h3>重新获取首次邀请</h3>
          <pre tabIndex={0}>{setup.setupCommand}</pre>
          <h3>停止服务</h3>
          <pre tabIndex={0}>{setup.stopCommand}</pre>
          <PocketButton variant="ghost" onClick={() => void openExternalUrl(setup.docsUrl)}>
            长期使用：绑定固定域名 <ExternalLink size={14} />
          </PocketButton>
        </div>
      </PocketModal>
      <PocketButton variant="soft" size="lg" data-testid="onboarding-quick-continue" onClick={onContinue}>
        已有邀请链接，继续
      </PocketButton>
    </section>
  );
}
