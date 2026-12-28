import { Copy, Trash2, ArrowUp, ArrowDown, ImagePlus, Type, Circle, Square, MousePointer2 } from "lucide-react";
import { clamp, type Board, type BoardEditor, type Layer } from "../../app/components/FreeCanvas";
import { Btn, Field, inputCls } from "../ui";
import { moveIndex } from "../fields";

export function createLayer(kind: Layer["kind"], order: number): Layer {
  const text = kind === "button" ? "Explore" : kind === "text" ? "Your heading" : "";
  const button = kind === "button";
  return {
    id: crypto.randomUUID(), kind, text, size: button ? 32 : 72,
    bold: true, align: "center", href: "", color: button ? "#ffffff" : "#30261c", fill: "#b18243",
    desktop: { x: 22 + order % 6 * 3, y: 24 + order % 6 * 4, w: kind === "text" ? 56 : 26, h: button ? 14 : 32, angle: 0 },
  };
}

export default function BoardPanel({ board, edit, change, addImage, destinations, transfer }: {
  destinations: { uid: string; name: string }[];
  transfer: (id: string, uid: string) => void;
  board: Board; edit: BoardEditor; change: (next: Board, structural?: boolean) => void; addImage: () => void;
}) {
  const { layers } = board;
  const index = layers.findIndex((l) => l.id === edit.selected);
  const layer = layers[index];
  const box = layer?.[edit.device] ?? layer?.desktop;
  const append = (item: Layer) => {
    change({ ...board, layers: [...layers, item] }, true);
    edit.select(item.id);
  };
  const patch = (values: Partial<Layer>) => edit.patch(layer.id, values);
  const reorder = (delta: number) => change({ ...board, layers: moveIndex(layers, index, delta) }, true);
  return (
    <div className="space-y-4">
      <p className="text-xs text-muted-foreground">Double-click to edit. Drag the blue handle to resize. Use arrow keys for small moves.</p>
      <div className="grid grid-cols-3 gap-1">
        {([["text", "Text", Type], ["image", "Image", ImagePlus], ["button", "Button", MousePointer2],
           ["rectangle", "Box", Square], ["ellipse", "Oval", Circle]] as const).map(([kind, name, Icon]) =>
          <Btn key={kind} size="sm" disabled={layers.length >= 60} onClick={() => kind === "image" ? addImage() : append(createLayer(kind, layers.length))}>
            <Icon size={14} /> {name}
          </Btn>)}
      </div>
      <div className="flex items-center gap-4">
        <Field label="Background"><input aria-label="Canvas background" type="color" value={board.background}
          onChange={(e) => change({ ...board, background: e.target.value })} /></Field>
        <Field label="Canvas height"><input aria-label="Canvas height" type="range" min={25} max={180} value={board.height}
          onChange={(e) => change({ ...board, height: Number(e.target.value) })} /></Field>
      </div>
      {layer && <div className="space-y-3 rounded-lg border border-border bg-background p-3">
        <div className="flex flex-wrap items-center gap-1">
          <Btn size="sm" disabled={index === layers.length - 1} onClick={() => reorder(1)}><ArrowUp size={14}/>Forward</Btn>
          <Btn size="sm" disabled={!index} onClick={() => reorder(-1)}><ArrowDown size={14}/>Back</Btn>
          <Btn size="sm" aria-label="Duplicate layer" disabled={layers.length >= 60} onClick={() => {
            const shifted = { ...box, x: Math.min(100 - box.w, box.x + 3), y: Math.min(100 - box.h, box.y + 3) };
            append({ ...layer, id: crypto.randomUUID(), [edit.device]: shifted });
          }}><Copy size={14}/></Btn>
          <Btn size="sm" aria-label="Delete layer" onClick={() => {
            change({ ...board, layers: layers.filter((l) => l.id !== layer.id) }, true);
            edit.select(null);
          }}><Trash2 size={14}/></Btn>
        </div>
        {destinations.length > 0 && <select className={inputCls} aria-label="Move to canvas" value=""
          onChange={(event) => transfer(layer.id, event.target.value)}>
          <option value="" disabled>Move to another canvas…</option>
          {destinations.map((d) => <option key={d.uid} value={d.uid}>{d.name}</option>)}
        </select>}
        {layer.kind === "image" && <>
          <Btn size="sm" onClick={() => edit.image(layer.id)}>Replace image</Btn>
          <Field label="Image description"><input className={inputCls} value={layer.image?.alt ?? ""} maxLength={500}
            onChange={(e) => layer.image && patch({ image: { ...layer.image, alt: e.target.value } })} /></Field>
        </>}
        {layer.kind === "button" && <Field label="Link (site path or HTTPS)">
          <input className={inputCls} value={layer.href} placeholder="/museum" onChange={(e) => patch({ href: e.target.value })} />
        </Field>}
        {(layer.kind === "text" || layer.kind === "button") && <>
          <textarea aria-label="Layer text" className={inputCls} maxLength={3000} value={layer.text} onChange={(e) => patch({ text: e.target.value })}/>
          <div className="flex flex-wrap items-center gap-2">
            <input type="color" aria-label="Text color" value={layer.color} onChange={(e) => patch({ color: e.target.value })}/>
            <Btn size="sm" aria-pressed={layer.bold} variant={layer.bold ? "accent" : "ghost"} onClick={() => patch({ bold: !layer.bold })}>Bold</Btn>
            <select aria-label="Alignment" value={layer.align} onChange={(e) => patch({ align: e.target.value as Layer["align"] })}>
              <option value="left">Left</option><option value="center">Center</option><option value="right">Right</option>
            </select>
          </div>
          <Field label={`Text size · ${layer.size}`}><input aria-label="Text size" className="w-full" type="range" min={8} max={240} value={layer.size} onChange={(e) => patch({ size: Number(e.target.value) })} /></Field>
        </>}
        {layer.kind !== "text" && layer.kind !== "image" && <Field label="Fill">
          <input type="color" aria-label="Fill color" value={layer.fill} onChange={(e) => patch({ fill: e.target.value })}/>
        </Field>}
        <p className="text-xs text-muted-foreground">Move and resize for {edit.device}. Smaller screens inherit the desktop layout until adjusted.</p>
        {([["x","Left",0,100-box.w],["y","Top",0,100-box.h],["w","Width",2,100-box.x],
          ["h","Height",2,100-box.y],["angle","Rotation",-180,180]] as const).map(([key,name,min,max]) => (
          <label className="flex items-center gap-2 text-xs" key={key}>
            <span className="w-14">{name}</span>
            <input aria-label={name} className="min-w-0 flex-1" type="range" min={min} max={max} step={key === "angle" ? 1 : 0.1}
              value={box[key]} onChange={(e) => patch({ [edit.device]: { ...box, [key]: clamp(Number(e.target.value), min, max) } })}/>
            <span className="w-10 text-right">{Math.round(box[key])}{key === "angle" ? "°" : "%"}</span>
          </label>
        ))}
        {edit.device !== "desktop" && layer[edit.device] && <Btn size="sm" onClick={() => patch({ [edit.device]: undefined })}>Use desktop layout</Btn>}
      </div>}
      <p className="text-sm font-medium">Layers · {layers.length}</p>
      <div className="max-h-56 overflow-y-auto">
        {[...layers].reverse().map((item) => <button key={item.id} type="button" aria-pressed={item.id === edit.selected}
          className="block w-full truncate rounded-md p-2 text-left text-sm hover:bg-secondary aria-pressed:bg-primary aria-pressed:text-primary-foreground"
          onClick={() => edit.select(item.id)}>{item.text || item.image?.alt || item.kind}</button>)}
      </div>
    </div>
  );
}
