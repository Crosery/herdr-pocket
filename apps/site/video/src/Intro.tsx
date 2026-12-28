import React from "react";
import { linearTiming, TransitionSeries, type TransitionPresentation } from "@remotion/transitions";
import { fade } from "@remotion/transitions/fade";
import { slide } from "@remotion/transitions/slide";
import {
  SceneHook,
  SceneHandover,
  SceneTeamBrowser,
  ScenePlatform,
  SceneFinale,
} from "./scenes";

// 60 fps flagship timing: 2400 total frames = 40.000 seconds exact,
// aligned with the musical phrase boundaries at 0s / 4s / 8s / 14.5s / 24.5s / 34s / 40s.
export const FPS = 60;
export const T = 18;
export const SCENES: [React.FC, number][] = [
  [SceneHook, 258],
  [SceneHandover, 648],
  [SceneTeamBrowser, 618],
  [ScenePlatform, 588],
  [SceneFinale, 360],
];
export const INTRO_FRAMES = SCENES.reduce((a, [, d]) => a + d, 0) - T * (SCENES.length - 1);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const presentations: TransitionPresentation<any>[] = [
  fade(),
  slide({ direction: "from-right" }),
  fade(),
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
