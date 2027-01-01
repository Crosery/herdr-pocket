import type {
  AssistantConnectorConfig, PhoneTeamMessage, PhoneTeamSummary, SocialPhoneAccount, SocialPhoneActivityEvent, SocialPhoneThread,
} from "@herdr-pocket/protocol";
import type {
  MobilePhoneExternalThread, MobilePhonePartnerThread, MobilePhoneSkinPalette,
} from "../lib/mobilePhoneSkins";
import type { MobilePhoneSocialFilter as MobilePhoneSocialChannel } from "../lib/mobilePhoneSources";

export interface MobilePhoneJournalTabProps {
  skin: MobilePhoneSkinPalette;
  isDefaultTheme?: boolean;
  isDark?: boolean;
  assistantId: string;
  assistantName: string;
  botSoulSummary?: string;
  botMemorySummary?: string;
  reducedMotion: boolean;
  externalThreads?: readonly MobilePhoneExternalThread[];
  scopedConnectors?: readonly AssistantConnectorConfig[];
  online?: boolean;
  server?: string | null;
  tokenOverride?: string | null;
  fetchImpl?: typeof fetch;
  deviceId?: string | null;
  generationUid?: string;
  authorized?: boolean;
  activityOnly?: boolean;
  teamRooms?: readonly PhoneTeamSummary[];
  teamMessagesByRoom?: ReadonlyMap<string, readonly PhoneTeamMessage[]>;
  recentActivity?: readonly SocialPhoneActivityEvent[];
  remoteSocialThreads?: readonly SocialPhoneThread[];
  remoteAccounts?: readonly SocialPhoneAccount[];
  partnerThreads?: readonly MobilePhonePartnerThread[];
  onOpenTeamRoom?: (roomId: string) => void;
  onOpenThread?: (id: string) => void;
  onOpenAgent?: (key: string, available: () => boolean) => Promise<boolean>;
  onRefreshSocialPhone?: () => void;
  onFilterByChannel?: (channel: MobilePhoneSocialChannel) => void;
  onRegisterBackHandler?: (handler: (() => boolean) | null) => void;
}
