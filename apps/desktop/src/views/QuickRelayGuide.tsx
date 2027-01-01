import { useState } from "react";
import { Check, Copy, ExternalLink } from "lucide-react";
import { PocketButton, PocketModal, useToast } from "../components/PocketUI";
import { copyToClipboard, detectPlatform, openExternalUrl } from "../lib/bridge";
import { quickRelaySetup } from "../lib/quickRelaySetup";

export function QuickRelayGuide() {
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
      <h3>用 Cloudflare Tunnel 临时接入</h3>
      <p>{setup.requirement} 在{setup.terminal}以普通用户粘贴命令并回车。</p>
      <div className="row wrap wf-commands">
        <PocketButton variant="soft" data-testid="onboarding-quick-copy" onClick={() => void copy()}>
          {copied ? <Check size={15} /> : <Copy size={15} />}
          {copied ? "已复制，去终端运行" : "复制初始化命令"}
        </PocketButton>
        <PocketButton variant="ghost" className="wf-text-btn" data-testid="onboarding-commands" onClick={() => setShowCommands(true)}>
          查看命令与停止方式
        </PocketButton>
      </div>
      <p>运行后会创建临时公网地址，重启后会变。已有邀请可直接填写。</p>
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
      <h3>连接工作台</h3>
      <p>看到「公网已连通」后，粘贴 <code>link=</code> 后的完整链接。</p>
    </section>
  );
}
