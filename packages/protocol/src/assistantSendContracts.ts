/** Send-chain capability advertisement returned by upgraded Relays in `GET /v1/assistant`. */
export interface AssistantSendCapabilities {
  maxTextChars: number;
  clientMessageId?: boolean;
  scopedStop?: boolean;
}
