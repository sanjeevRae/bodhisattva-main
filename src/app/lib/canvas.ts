import type { CSSProperties } from "react";
import type { CmsSection } from "./api";

export type Device = "desktop" | "tablet" | "mobile";
export type Offset = { x: number; y: number };

// Only source-defined paths receive handles. Never interpret stored CSS or selectors.
export function canvas(section: CmsSection, path: string, image = false) {
  const positions = section.design?.positions?.[path];
  const style: Record<string, string> = {};
  for (const device of ["desktop", "tablet", "mobile"] as const) {
    const offset: Offset | undefined = positions?.[device];
    if (!offset || !Number.isFinite(offset.x) || !Number.isFinite(offset.y)) continue;
    style[`--move-${device}`] = `${offset.x}vw ${offset.y}px`;
  }
  return {
    "data-canvas-field": path,
    "data-canvas-image": image || undefined,
    "data-positioned": positions ? "true" : undefined,
    style: positions ? style as CSSProperties : undefined,
  };
}
