import React from "react";
import { linearTiming, TransitionSeries, type TransitionPresentation } from "@remotion/transitions";
import { fade } from "@remotion/transitions/fade";
import { slide } from "@remotion/transitions/slide";
import {
  SceneOpen,
  SceneWorkbench,
  SceneXiaoyang,
  SceneBrowser,
  SceneTelemetry,
  SceneOutro,
} from "./scenes";

export const T = 16;
export const SCENES: [React.FC, number][] = [
  [SceneOpen, 210],
  [SceneWorkbench, 250],
  [SceneXiaoyang, 240],
  [SceneBrowser, 250],
  [SceneTelemetry, 230],
  [SceneOutro, 250],
];
export const INTRO_FRAMES = SCENES.reduce((a, [, d]) => a + d, 0) - T * (SCENES.length - 1);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const presentations: TransitionPresentation<any>[] = [
  fade(),
  slide({ direction: "from-right" }),
  fade(),
  slide({ direction: "from-bottom" }),
  fade(),
];

export const Intro: React.FC = () => (
  <TransitionSeries>
    {SCENES.flatMap(([Scene, d], i) => {
      const seq = (
        <TransitionSeries.Sequence key={`s${i}`} durationInFrames={d}>
          <Scene />
        </TransitionSeries.Sequence>
      );
      if (i === SCENES.length - 1) return [seq];
      return [
        seq,
        <TransitionSeries.Transition
          key={`t${i}`}
          presentation={presentations[i]}
          timing={linearTiming({ durationInFrames: T })}
        />,
      ];
    })}
  </TransitionSeries>
);
