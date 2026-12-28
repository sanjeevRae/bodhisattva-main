import type { BoardEditor } from "../../app/components/FreeCanvas";
import { useEffect, useRef, useState } from "react";
import { Check, ImagePlus, RotateCcw } from "lucide-react";
import type { Device, Offset } from "../../app/lib/canvas";
import { getPath } from "../fields";
import type { PreviewSection } from "./PagePreview";

export interface CanvasActions {
  board(uid: string): BoardEditor;
  text(uid: string, path: string, value: string): void;
  move(uid: string, path: string, position: Offset | null): void;
  image(uid: string, path: string, file?: File): void;
}

interface Hit {
  node: HTMLElement;
  uid: string;
  path: string;
  image: boolean;
}

// The public markup remains inert. Only renderer-defined fields are targets.
// Use frame coordinates throughout, including when the parent scales the frame.
function hitTest(event: MouseEvent, imagesOnly = false): Hit | null {
  const target = event.target as HTMLElement;
  if (!target.closest || target.closest("[draggable=true]")) return null;
  const parent = target.closest<HTMLElement>("[data-preview-section-uid]");
  if (!parent) return null;
  const fields = parent.querySelectorAll<HTMLElement>("[data-canvas-field]");
  for (const node of Array.from(fields).reverse()) {
    const image = !!node.dataset.canvasImage;
    if (imagesOnly && !image) continue;
    const rect = node.getBoundingClientRect();
    if (!rect.width || !rect.height || event.clientX < rect.left || event.clientX > rect.right ||
        event.clientY < rect.top || event.clientY > rect.bottom) continue;
    const path = node.dataset.canvasField!;
    // A draft may contain untrusted source HTML. Never accept arbitrary object paths.
    if (image ? !/^(image|images\.\d{1,3}|backgroundImage)$/.test(path)
      : !/^(heading|headingLine1|headingAccent|eyebrow|subtext|caption|sectionLabel|(primaryCta|secondaryCta|cta|viewAllLink)\.label)$/.test(path)) continue;
    const ids = parent.dataset.previewSectionUids!.split(" ");
    const uid = ids.length > 1 && node.closest("form") ? ids[1] : ids[0];
    return { node, path, uid, image };
  }
  return null;
}

export default function CanvasTools(props: {
  actions: CanvasActions;
  sections: PreviewSection[];
  device: Device;
  selectedUid?: string | null;
  select: (uid: string) => void;
}) {
  const anchor = useRef<HTMLDivElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const [active, setActive] = useState<(Hit & { original: string }) | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const section = props.sections.find((s) => s.uid === active?.uid);

  useEffect(() => {
    const doc = anchor.current!.ownerDocument;
    const view = doc.defaultView!;
    let hover: HTMLElement | null = null;
    let drag: { hit: Hit; x: number; y: number; origin: Offset; rect: DOMRect; bounds: DOMRect;
      previous: string; position?: Offset } | null = null;
    let moved = false;

    function highlight(node: HTMLElement | null) {
      if (hover === node) return;
      hover?.removeAttribute("data-hovered");
      hover = node;
      hover?.setAttribute("data-hovered", "");
    }
    function down(e: PointerEvent) {
      if (anchor.current?.contains(e.target as Node) || e.button !== 0) return;
      setActive(null);
      moved = false;
      const hit = hitTest(e);
      if (!hit || hit.path === "backgroundImage") return;
      e.preventDefault();
      const target = latest.current.sections.find((s) => s.uid === hit.uid);
      if (!target) return;
      const origin = target.design?.positions?.[hit.path]?.[latest.current.device] ?? { x: 0, y: 0 };
      drag = { hit, origin, x: e.clientX, y: e.clientY, rect: hit.node.getBoundingClientRect(),
        previous: hit.node.style.translate,
        bounds: hit.node.closest("[data-preview-section-uid]")!.getBoundingClientRect() };
      (e.target as HTMLElement).setPointerCapture(e.pointerId);
    }
    function move(e: PointerEvent) {
      if (!drag) {
        highlight(hitTest(e)?.node ?? null);
        return;
      }
      const { origin, rect, bounds, hit } = drag;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (!moved && Math.hypot(dx, dy) < 5) return;
      moved = true;
      const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
      const x = clamp(origin.x + clamp(dx, bounds.left - rect.left, bounds.right - rect.right) * 100 / view.innerWidth, -100, 100);
      const y = clamp(origin.y + clamp(dy, bounds.top - rect.top, bounds.bottom - rect.bottom), -2000, 2000);
      drag.position = { x: Math.round(x * 100) / 100, y: Math.round(y) };
      hit.node.style.translate = `${x}vw ${y}px`;
    }
    function finish(e?: Event) {
      if (!drag) return;
      const { hit, previous, position } = drag;
      drag = null;
      hit.node.style.translate = previous;
      if (position && e?.type === "pointerup") {
        latest.current.select(hit.uid);
        latest.current.actions.move(hit.uid, hit.path, position);
      }
    }
    function click(e: MouseEvent) {
      if (anchor.current?.contains(e.target as Node)) return;
      if (moved) {
        moved = false;
        e.stopPropagation();
        return;
      }
      const hit = hitTest(e);
      if (!hit) return;
      const current = latest.current.sections.find((s) => s.uid === hit.uid);
      const value = getPath(current?.config, hit.path);
      if (!hit.image && typeof value !== "string") return;
      e.stopPropagation();
      latest.current.select(hit.uid);
      setActive({ ...hit, original: hit.image ? "" : value });
    }
    function files(e: DragEvent) {
      if (!e.dataTransfer?.types.includes("Files") || (e.target as HTMLElement).closest("[data-board]")) return;
      e.preventDefault();
      e.stopPropagation();
      const hit = hitTest(e, true);
      highlight(hit?.node ?? null);
      if (e.type === "drop" && hit && e.dataTransfer.files[0]) {
        setActive(null);
        latest.current.select(hit.uid);
        latest.current.actions.image(hit.uid, hit.path, e.dataTransfer.files[0]);
      }
    }
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    doc.addEventListener("pointerdown", down, options);
    doc.addEventListener("pointermove", move, options);
    doc.addEventListener("pointerup", finish, options);
    doc.addEventListener("pointercancel", finish, options);
    doc.addEventListener("click", click, options);
    doc.addEventListener("dragover", files, options);
    doc.addEventListener("drop", files, options);
    doc.addEventListener("scroll", (event) => {
      if (event.target === doc) setActive(null);
    }, options);
    doc.addEventListener("pointerleave", () => highlight(null), { signal: controller.signal });
    return () => { controller.abort(); finish(); highlight(null); };
  }, []);

  useEffect(() => {
    if (!active) return;
    field.current?.focus({ preventScroll: true });
    field.current?.select();
    active.node.setAttribute("data-editing", "");
    return () => active.node.removeAttribute("data-editing");
  }, [active]);

  useEffect(() => {
    setActive((current) => current?.uid === props.selectedUid ? current : null);
  }, [props.selectedUid]);

  const rect = active?.node.getBoundingClientRect();
  const view = anchor.current?.ownerDocument.defaultView;
  const width = Math.min((view?.innerWidth ?? 390) - 16, props.device === "desktop" ? 660 : 440);
  return (
    <div ref={anchor}>
      {active && section && rect && view && active.node.isConnected && (
        <div className="fixed z-[100] flex items-center gap-2 rounded-xl bg-white p-2 text-black shadow-xl"
          style={{ width, left: Math.max(8, Math.min(rect.left, view.innerWidth - width - 8)),
            top: rect.top > 86 ? rect.top - 74 : Math.min(rect.bottom + 8, view.innerHeight - 82),
            fontSize: props.device === "desktop" ? 24 : 16 }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Escape" && !active.image) props.actions.text(active.uid, active.path, active.original);
            if (e.key === "Enter" && e.target !== field.current) return;
            if (e.key === "Enter" || e.key === "Escape") setActive(null);
          }}>
          {active.image ? (
            <button className="flex flex-1 items-center gap-2 p-2" onClick={() => {
              props.actions.image(active.uid, active.path);
              setActive(null);
            }}><ImagePlus /> Replace image</button>
          ) : (
            <input ref={field} aria-label="Edit text on canvas" className="min-w-0 flex-1 rounded-lg border px-3 py-2"
              style={{ fontSize: "inherit" }} value={getPath(section.config, active.path) ?? ""}
              onChange={(e) => props.actions.text(active.uid, active.path, e.target.value)} />
          )}
          {section.design?.positions?.[active.path]?.[props.device] && (
            <button className="p-2" aria-label="Reset position" title="Reset position"
              onClick={() => { props.actions.move(active.uid, active.path, null); setActive(null); }}><RotateCcw /></button>
          )}
          <button className="rounded-lg bg-black p-3 text-white" aria-label="Done" onClick={() => setActive(null)}><Check /></button>
        </div>
      )}
    </div>
  );
}
