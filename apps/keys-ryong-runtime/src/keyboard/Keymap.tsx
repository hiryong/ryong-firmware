import {
  PhysicalLayout,
  Keymap as KeymapMsg,
} from "@zmkfirmware/zmk-studio-ts-client/keymap";
import type { GetBehaviorDetailsResponse } from "@zmkfirmware/zmk-studio-ts-client/behaviors";

import {
  LayoutZoom,
  PhysicalLayout as PhysicalLayoutComp,
} from "./PhysicalLayout";
import { legendFor, legendFit, legendFit3d, useKeycapLang } from "../ryong/keyLegend";
import { KeyIcon } from "../ryong/KeyIcon";
import { useContext } from "react";
import { RuntimeBindingsContext, namedRuntimeBindings } from "../ryong/runtime/bindings";

type BehaviorMap = Record<number, GetBehaviorDetailsResponse>;

export interface KeymapProps {
  layout: PhysicalLayout;
  keymap: KeymapMsg;
  behaviors: BehaviorMap;
  scale: LayoutZoom;
  selectedLayerIndex: number;
  selectedKeyPosition: number | undefined;
  onKeyPositionClicked: (keyPosition: number) => void;
}

export const Keymap = ({
  layout,
  keymap,
  behaviors,
  scale,
  selectedLayerIndex,
  selectedKeyPosition,
  onKeyPositionClicked,
}: KeymapProps) => {
  // Saved macros / tap dances show their own names, not "Runtime Macro".
  const named = namedRuntimeBindings(useContext(RuntimeBindingsContext));
  useKeycapLang(); // re-render when the keycap language changes
  if (!keymap.layers[selectedLayerIndex]) {
    return <></>;
  }

  const positions = layout.keys.map((k, i) => {
    if (i >= keymap.layers[selectedLayerIndex].bindings.length) {
      return {
        id: `${keymap.layers[selectedLayerIndex].id}-${i}`,
        header: "Unknown",
        x: k.x / 100.0,
        y: k.y / 100.0,
        width: k.width / 100,
        height: k.height / 100.0,
        children: <span></span>,
      };
    }

    const b = keymap.layers[selectedLayerIndex].bindings[i];
    const own = named.find((n) => n.binding.behaviorId === b.behaviorId && n.binding.param1 === b.param1);
    const legend = own ? { main: own.label || (own.kind === "macro" ? "Macro" : "Tap Dance"), sub: own.kind === "macro" ? "MACRO" : "TD", quiet: false, icon: undefined }
      : legendFor(b, behaviors, keymap, k.width / 100);
    return {
      id: `${keymap.layers[selectedLayerIndex].id}-${i}`,
      header:
        behaviors[keymap.layers[selectedLayerIndex].bindings[i].behaviorId]
          ?.displayName || "Unknown",
      sub: legend.sub ?? "",
      quiet: legend.quiet,
      x: k.x / 100.0,
      y: k.y / 100.0,
      width: k.width / 100,
      height: k.height / 100.0,
      r: (k.r || 0) / 100.0,
      rx: (k.rx || 0) / 100.0,
      ry: (k.ry || 0) / 100.0,
      children: (() => {
        const f = legendFit(legend.main, k.width / 100), f3 = legendFit3d(legend.main, k.width / 100);
        return (
          <span
            data-ry-long={!legend.icon && f.lines > 1 ? "" : undefined}
            data-ry-long3={!legend.icon && f3.lines > 1 ? "" : undefined}
            style={{ ["--fit" as string]: legend.icon ? 1 : f.fit, ["--fit3" as string]: legend.icon ? 1 : f3.fit }}
          >
            {legend.icon ? <KeyIcon name={legend.icon} label={legend.main} /> : legend.main}
          </span>
        );
      })(),
    };
  });

  return (
    <PhysicalLayoutComp
      positions={positions}
      oneU={48}
      hoverZoom={true}
      zoom={scale}
      selectedPosition={selectedKeyPosition}
      onPositionClicked={onKeyPositionClicked}
    />
  );
};
