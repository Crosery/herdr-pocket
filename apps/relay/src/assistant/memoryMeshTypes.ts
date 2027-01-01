import type {
  AssistantMemoryAuthority,
  AssistantMemoryEdgeRelation,
  AssistantMemoryTemporalKind,
  AssistantMemoryValidity,
} from "@herdr-pocket/protocol";

export interface MemoryMeshNodeInput {
  id: string;
  fact: string;
  summary?: string;
  category?: string;
  tags: string[];
  temporalKind: AssistantMemoryTemporalKind;
  authority: AssistantMemoryAuthority;
  validity: AssistantMemoryValidity;
  confidence: number;
  pinned: boolean;
  updatedAt: number;
  lastRecalledAt?: number;
}

export interface MemoryMeshEdgeInput {
  id: string;
  sourceId: string;
  targetId: string;
  relation: AssistantMemoryEdgeRelation;
  weight: number;
}
