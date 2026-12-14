// Compact vector QR renderer for Remotion SceneOutro.
import React from "react";
import { PALETTE } from "./kit";

export const VectorQr: React.FC<{ size?: number; seed?: number }> = ({ size = 184, seed = 7 }) => {
  const n = 21;
  let s = seed;
  const rnd = () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647;
  };
  let d = "";
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const finder = (ox: number, oy: number) => {
        const dx = x - ox;
        const dy = y - oy;
        if (dx < 0 || dy < 0 || dx > 6 || dy > 6) return null;
        return dx === 0 || dy === 0 || dx === 6 || dy === 6 || (dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4);
      };
      const on = finder(0, 0) ?? finder(n - 7, 0) ?? finder(0, n - 7) ?? rnd() > 0.52;
      if (on) d += `M${x} ${y}h1v1h-1z`;
    }
  }
  return (
    <div
      style={{
        width: size,
        height: size,
        padding: 14,
        borderRadius: 18,
        background: "#FFFFFF",
        border: `1px solid ${PALETTE.alabasterLine}`,
        boxShadow: "0 18px 40px -24px rgba(17,18,20,0.35)",
      }}
    >
      <svg viewBox={`0 0 ${n} ${n}`} width="100%" height="100%" shapeRendering="crispEdges">
        <path d={d} fill={PALETTE.inkDark} />
      </svg>
    </div>
  );
};
