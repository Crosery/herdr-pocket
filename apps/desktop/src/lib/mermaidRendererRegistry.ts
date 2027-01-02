import type { ComponentType } from "react";

export type MermaidRendererComponent = ComponentType<{ code: string; streaming?: boolean }>;

let registeredMermaidRenderer: MermaidRendererComponent | null = null;

/** Registers the UI-layer Mermaid diagram component without introducing a `lib/ -> components/` edge. */
export function registerMermaidDiagramRenderer(renderer: MermaidRendererComponent): void {
  registeredMermaidRenderer = renderer;
}

export function getMermaidDiagramRenderer(): MermaidRendererComponent | null {
  return registeredMermaidRenderer;
}
