/** Configuration errors and connector records shared by the settings API and channel adapters. */
import type { RpcErrorCode } from "@herdr-pocket/protocol";

export class ConfigError extends Error {
  readonly status: number;
  readonly code: RpcErrorCode;
  constructor(status: number, code: RpcErrorCode, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface FeishuConnectorSecret {
  kind: "feishu";
  region: "feishu" | "lark";
  appId: string;
  appSecret: string;
  ownerOpenId?: string;
  botOpenId?: string;
  botName?: string;
  allowedOpenIds?: string[];
  updatedAt?: number;
}

export interface QqConnectorSecret {
  kind: "qq";
  appId: string;
  appSecret: string;
  ownerOpenId?: string;
  botName?: string;
  allowedOpenIds?: string[];
  updatedAt?: number;
}

export interface WechatConnectorSecret {
  kind: "wechat";
  botToken: string;
  baseUrl: string;
  botId?: string;
  ownerIlinkId?: string;
  lastContextToken?: string;
  updatesBuf?: string;
  botName?: string;
  allowedIlinkIds?: string[];
  updatedAt?: number;
  appSecret?: undefined;
  ownerOpenId?: undefined;
}

export interface WecomConnectorSecret {
  kind: "wecom";
  botId: string;
  secret: string;
  wsUrl?: string;
  ownerUserId?: string;
  botName?: string;
  allowedUserIds?: string[];
  updatedAt?: number;
  appSecret?: undefined;
  ownerOpenId?: undefined;
}

export interface DingtalkConnectorSecret {
  kind: "dingtalk";
  clientId: string;
  clientSecret: string;
  ownerStaffId?: string;
  botName?: string;
  allowedStaffIds?: string[];
  updatedAt?: number;
  appSecret?: undefined;
  ownerOpenId?: undefined;
}

export type ConnectorSecretRecord =
  | FeishuConnectorSecret
  | QqConnectorSecret
  | WechatConnectorSecret
  | WecomConnectorSecret
  | DingtalkConnectorSecret;

export function isValidConnectorSecretRecord(raw: unknown): raw is ConnectorSecretRecord {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  switch (r.kind) {
    case "feishu":
      return typeof r.appId === "string" && r.appId.trim().length > 0 && typeof r.appSecret === "string" && r.appSecret.trim().length > 0;
    case "qq":
      return typeof r.appId === "string" && r.appId.trim().length > 0 && typeof r.appSecret === "string" && r.appSecret.trim().length > 0;
    case "wechat":
      return typeof r.botToken === "string" && r.botToken.trim().length > 0 && typeof r.baseUrl === "string" && r.baseUrl.trim().length > 0;
    case "wecom":
      return typeof r.botId === "string" && r.botId.trim().length > 0 && typeof r.secret === "string" && r.secret.trim().length > 0;
    case "dingtalk":
      return typeof r.clientId === "string" && r.clientId.trim().length > 0 && typeof r.clientSecret === "string" && r.clientSecret.trim().length > 0;
    default:
      return false;
  }
}
