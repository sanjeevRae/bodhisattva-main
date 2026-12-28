import { useRef, useState, type CSSProperties, type PointerEvent } from "react";
import type { Device } from "../lib/canvas";

export type Box = { x: number; y: number; w: number; h: number; angle: number };
export type Layer = {
  id: string;
  kind: "text" | "image" | "button" | "rectangle" | "ellipse";
  text: string;
  size: number;
  color: string;
  fill: string;
  bold: boolean;
  align: "left" | "center" | "right";
  href: string;
  image?: { url: string; alt: string };
  desktop: Box;
  tablet?: Box;
  mobile?: Box;
};
export type Board = { height: number; background: string; layers: Layer[] };
export type BoardEditor = {
  device: Device;
  selected: string | null;
  select(id: string | null): void;
  patch(id: string, changes: Partial<Layer>, structural?: boolean): void;
  image(id: string | null, file?: File): void;
};

export const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max));
const round = (n: number) => Math.round(n * 100) / 100;
function geometry(layer: Layer, view?: Device, live?: Box) {
  const vars: Record<string, string> = {};
  for (const device of ["desktop", "tablet", "mobile"] as const) {
    const box = view === device && live ? live : layer[device] ?? layer.desktop;
    for (const key of ["x", "y", "w", "h", "angle"] as const) {
      vars[`--${device}-${key}`] = box[key] + (key === "angle" ? "deg" : "%");
    }
  }
  return vars as CSSProperties;
}

function CanvasLayer({ layer, edit }: { layer: Layer; edit?: BoardEditor }) {
  const [live, setLive] = useState<Box>();
  const [typing, setTyping] = useState(false);
  const drag = useRef<{ x: number; y: number; box: Box; bounds: DOMRect; resize: boolean; next?: Box } | undefined>(undefined);
  const active = edit?.selected === layer.id;
  const text = layer.kind === "text" || layer.kind === "button";
  const begin = (event: PointerEvent<HTMLDivElement>) => {
    if (!edit || typing || event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    const el = event.currentTarget;
    el.focus({ preventScroll: true });
    el.setPointerCapture(event.pointerId);
    edit.select(layer.id);
    drag.current = {
      x: event.clientX, y: event.clientY, box: layer[edit.device] ?? layer.desktop,
      bounds: el.parentElement!.getBoundingClientRect(),
      resize: (event.target as HTMLElement).hasAttribute("data-resize"),
    };
  };
  const move = (event: PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const { x, y, w, h } = d.box;
    const dx = 100 * (event.clientX - d.x) / d.bounds.width;
    const dy = 100 * (event.clientY - d.y) / d.bounds.height;
    d.next = d.resize
      ? { ...d.box, w: round(clamp(w + dx, 2, 100 - x)), h: round(clamp(h + dy, 2, 100 - y)) }
      : { ...d.box, x: round(clamp(x + dx, 0, 100 - w)), y: round(clamp(y + dy, 0, 100 - h)) };
    setLive(d.next);
  };
  const finish = (cancel = false) => {
    const next = drag.current?.next;
    if (!cancel && next && edit) edit.patch(layer.id, { [edit.device]: next }, true);
    drag.current = undefined;
    setLive(undefined);
  };
  const label = layer.text || layer.image?.alt || layer.kind;
  return (
    <div className={edit ? "museum-layer select-none" : "museum-layer"} data-layer={layer.id}
      aria-label={edit ? label : undefined} tabIndex={edit ? 0 : undefined}
      style={{
        ...geometry(layer, edit?.device, live),
        backgroundColor: layer.kind === "text" ? "transparent" : layer.fill,
        color: layer.color, fontWeight: layer.bold ? 700 : 400,
        fontSize: `${layer.size / 14.4}cqw`, lineHeight: 1.15, textAlign: layer.align,
        borderRadius: layer.kind === "ellipse" ? "50%" : layer.kind === "button" ? "0.5cqw" : 0,
        outline: active ? "3px solid #0098c4" : undefined,
        cursor: edit ? "move" : undefined, touchAction: edit ? "none" : undefined,
      }}
      onPointerDown={begin} onPointerMove={move} onPointerUp={() => finish()}
      onPointerCancel={() => finish(true)} onLostPointerCapture={() => finish(true)}
      onFocus={(e) => { if (e.target === e.currentTarget) edit?.select(layer.id); }}
      onKeyDown={(e) => {
        if (!edit || typing) return;
        if (e.key === "Enter") {
          e.preventDefault();
          if (text) setTyping(true);
          if (layer.kind === "image") edit.image(layer.id);
          return;
        }
        const step = e.shiftKey ? 5 : 0.5;
        const dx = e.key === "ArrowRight" ? step : e.key === "ArrowLeft" ? -step : 0;
        const dy = e.key === "ArrowDown" ? step : e.key === "ArrowUp" ? -step : 0;
        if (!dx && !dy) return;
        e.preventDefault();
        const box = layer[edit.device] ?? layer.desktop;
        const x = clamp(box.x + dx, 0, 100 - box.w);
        const y = clamp(box.y + dy, 0, 100 - box.h);
        edit.patch(layer.id, { [edit.device]: { ...box, x, y } });
      }}
      onDoubleClick={() => {
        if (edit && text) setTyping(true);
        if (edit && layer.kind === "image") edit.image(layer.id);
      }}
      onDragOver={(e) => {
        if (edit && layer.kind === "image" && e.dataTransfer.types.includes("Files")) e.preventDefault();
      }}
      onDrop={(e) => {
        if (!edit || layer.kind !== "image" || !e.dataTransfer.files.length) return;
        e.preventDefault();
        e.stopPropagation();
        edit.image(layer.id, e.dataTransfer.files[0]);
      }}
    >
      {layer.image && layer.kind === "image" && <img draggable={false} src={layer.image.url} alt={layer.image.alt} className="size-full object-cover" />}
      {text && (typing && active && edit ? (
        <textarea aria-label="Edit layer text" autoFocus onFocus={(e) => e.target.select()} onBlur={() => setTyping(false)}
          onKeyDown={(e) => { if (e.key === "Escape") setTyping(false); }}
          className="size-full resize-none bg-transparent outline-none" style={{ font: "inherit", textAlign: "inherit", color: "inherit" }}
          maxLength={3000} value={layer.text} onChange={(e) => edit.patch(layer.id, { text: e.target.value })} />
      ) : <span className="block max-h-full w-full whitespace-pre-wrap break-words">{layer.text}</span>)}
      {!edit && layer.kind === "button" && /^(\/[^/\\]|\/$|https:\/\/)/.test(layer.href) &&
        <a className="absolute inset-0" href={layer.href} aria-label={layer.text} />}
      {active && !typing && <span data-resize title="Drag to resize" className="absolute -right-3 -bottom-3 size-10 lg:size-7 cursor-nwse-resize rounded-full border-4 border-white bg-sky-600 shadow" />}
    </div>
  );
}

export default function FreeCanvas({ board, edit }: { board: Board; edit?: BoardEditor }) {
  return (
    <section data-board className="relative isolate w-full overflow-hidden"
      style={{ containerType: "inline-size", background: board.background, aspectRatio: `100 / ${board.height}` }}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("Files")) event.preventDefault();
      }}
      onDrop={(event) => {
        if (!event.dataTransfer.files.length) return;
        event.preventDefault();
        event.stopPropagation();
        if (edit && board.layers.length < 60) edit.image(null, event.dataTransfer.files[0]);
      }}
      onClick={edit ? (e) => e.stopPropagation() : undefined}
      onKeyDown={edit ? (e) => e.stopPropagation() : undefined}
      onPointerDown={(e) => { if (e.target === e.currentTarget) edit?.select(null); }}>
      {edit && !board.layers.length && <p className="pointer-events-none absolute inset-0 grid place-items-center text-3xl text-stone-700">Add text, images or shapes using the fields panel</p>}
      {board.layers.map((layer) => <CanvasLayer key={layer.id} layer={layer} edit={edit} />)}
    </section>
  );
}
