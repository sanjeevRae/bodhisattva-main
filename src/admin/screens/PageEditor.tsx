import BoardPanel, { createLayer } from "./BoardPanel";
import type { Board, Layer } from "../../app/components/FreeCanvas";
/**
 * PageEditor — the three-panel visual builder (Roadmap Phase 4).
 *
 * Left: section navigator (dnd-kit drag reorder, visibility, duplicate,
 * delete, add from the 22-type library). Centre: live canvas rendering
 * the REAL public page in a true device-width iframe (PagePreview) —
 * never a mock. Right: property inspector driven by field-specs.ts.
 *
 * Editing model: local draft state over the server's draft revision.
 * Saves PUT the whole section list with the loaded revision id AND
 * version (optimistic concurrency + revision binding): a 409 surfaces a
 * conflict banner with a reload action — the server copy is never
 * silently overwritten. Autosave runs 2s after changes settle; the
 * status indicator always reflects the true state (unsaved / saving /
 * saved / conflict), and a save that returns after further edits never
 * marks the newer state saved or overwrites it with its own snapshot.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link, useParams } from "react-router";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  ArrowLeft,
  ArrowRight,
  Copy,
  Eye,
  EyeOff,
  GripVertical,
  History,
  Monitor,
  Plus,
  Redo2,
  Send,
  Smartphone,
  Tablet,
  Trash2,
  Undo2,
} from "lucide-react";
import MediaPicker from "../MediaPicker";
import type { CanvasActions } from "./CanvasTools";
import PagePreview, { type PreviewDevice } from "./PagePreview";
import {
  getCollections,
  getExhibitions,
  getFeaturedProducts,
  getFoundation,
  getNewsPayload,
  type ModuleData,
} from "../../app/lib/api";
import { ApiError, pagePath, pagesApi, mediaApi } from "../api";
import { DESIGN_FIELDS, SECTION_SPECS, SECTION_TYPES, sectionSummary } from "../field-specs";
import { useAuth } from "../AdminApp";
import { FieldRenderer, getPath, setPath, moveIndex, removeIndex } from "../fields";
import { confirmNavigation, setNavigationGuard } from "../guard";
import type { Draft, PageAdmin, Revision, MediaAsset } from "../types";
import {
  Badge,
  Btn,
  ConfirmDialog,
  ErrorBox,
  Field,
  Modal,
  Notice,
  Spinner,
  Switch,
  cx,
  formatDateTime,
  inputCls,
} from "../ui";

// ---------------------------------------------------------------------------
// Local draft model
// ---------------------------------------------------------------------------

interface LocalSection {
  uid: string;
  id: number | null;
  type: string;
  isVisible: boolean;
  config: Record<string, any>;
  design: Record<string, any> | null;
}

let uidCounter = 0;
function nextUid(): string {
  uidCounter += 1;
  return `s${uidCounter}-${Math.random().toString(36).slice(2, 8)}`;
}

function toLocal(draft: Draft): LocalSection[] {
  return draft.sections.map((section) => ({
    uid: nextUid(),
    id: section.id,
    type: section.type,
    isVisible: section.isVisible,
    config: section.config ?? {},
    design: section.design ?? null,
  }));
}

function toPayload(sections: LocalSection[]) {
  return sections.map((section) => ({
    type: section.type,
    isVisible: section.isVisible,
    config: section.config,
    design: section.design,
  }));
}

type SaveState = "saved" | "unsaved" | "saving" | "conflict" | "error";
type Device = PreviewDevice;

export default function PageEditor() {
  const { hasPermission } = useAuth();
  const canEdit = hasPermission("cms.pages.update");
  const [showFields, setShowFields] = useState(true);
  const [showSections, setShowSections] = useState(false);
  const inspector = useRef<HTMLDivElement>(null);
  const params = useParams();
  const pageId = Number(params.id);

  const [page, setPage] = useState<PageAdmin | null>(null);
  const [allPages, setAllPages] = useState<PageAdmin[]>([]);
  const [sections, setSections] = useState<LocalSection[]>([]);
  const [selectedUid, setSelectedUid] = useState<string | null>(null);
  // Inspector width is user-resizable (drag its left edge); the choice
  // persists across pages and visits.
  const [inspectorWidth, setInspectorWidth] = useState<number>(() => {
    try {
      const raw = Number(window.localStorage.getItem("bodhisattva-inspector-width"));
      return raw >= 300 && raw <= 560 ? raw : 360;
    } catch {
      return 360;
    }
  });
  const inspectorDrag = useRef<{ startX: number; startWidth: number } | null>(null);
  const onInspectorDragStart = (e: React.PointerEvent) => {
    inspectorDrag.current = { startX: e.clientX, startWidth: inspectorWidth };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    document.body.style.userSelect = "none";
  };
  const onInspectorDragMove = (e: React.PointerEvent) => {
    const drag = inspectorDrag.current;
    if (!drag) return;
    const next = Math.min(560, Math.max(300, drag.startWidth + (drag.startX - e.clientX)));
    setInspectorWidth(next);
  };
  const onInspectorDragEnd = () => {
    if (!inspectorDrag.current) return;
    inspectorDrag.current = null;
    document.body.style.userSelect = "";
    try {
      window.localStorage.setItem("bodhisattva-inspector-width", String(inspectorWidth));
    } catch {
      // Storage unavailable — the width just won't persist.
    }
  };
  const resetInspectorWidth = () => {
    setInspectorWidth(360);
    try {
      window.localStorage.removeItem("bodhisattva-inspector-width");
    } catch {
      // ignore
    }
  };
  const [loadError, setLoadError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);

  const [savedVersion, setSavedVersion] = useState(0);
  const [baselineJson, setBaselineJson] = useState("");
  const [saveState, setSaveState] = useState<SaveState>("saved");
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<unknown>(null);

  const [device, setDevice] = useState<Device>(() => window.innerWidth < 768 ? "mobile" : "desktop");
  const [search, setSearch] = useState("");
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [revisionsOpen, setRevisionsOpen] = useState(false);
  const [metaOpen, setMetaOpen] = useState(false);
  const [publishOpen, setPublishOpen] = useState(false);
  const [publishBusy, setPublishBusy] = useState(false);
  const [publishNotice, setPublishNotice] = useState<string | null>(null);
  const [preview, setPreview] = useState(false);
  const [layerId, setLayerId] = useState<string | null>(null);
  const [picker, setPicker] = useState<{ uid: string; path: string; url?: string; layerId?: string } | null>(null);
  const [uploading, setUploading] = useState(false);
  const [imageError, setImageError] = useState<unknown>(null);

  const undoStack = useRef<string[]>([]);
  const redoStack = useRef<string[]>([]);
  const lastHistoryPush = useRef(0);
  const [historyTick, setHistoryTick] = useState(0);
  const savingRef = useRef(false);
  const sectionsRef = useRef<LocalSection[]>([]);
  sectionsRef.current = sections;
  const versionRef = useRef(0);
  versionRef.current = savedVersion;
  // The draft revision this editor loaded; saves are bound to it
  // server-side, and it does not change when a save bumps the version.
  const revisionRef = useRef(0);

  const payloadJson = useMemo(() => JSON.stringify(toPayload(sections)), [sections]);
  const dirty = baselineJson !== "" && payloadJson !== baselineJson;

  // -------------------------------------------------------------- load ---
  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [pageData, draftData, pagesData] = await Promise.all([
        pagesApi.get(pageId),
        pagesApi.getDraft(pageId),
        pagesApi.list(),
      ]);
      const local = toLocal(draftData);
      setPage(pageData);
      setSavedAt(null);
      setAllPages(pagesData.items);
      setSections(local);
      revisionRef.current = draftData.revisionId;
      setSavedVersion(draftData.version);
      setBaselineJson(JSON.stringify(toPayload(local)));
      setSelectedUid(local[0]?.uid ?? null);
      setSaveState("saved");
      setSaveError(null);
      undoStack.current = [];
      redoStack.current = [];
      setHistoryTick((t) => t + 1);
      setLoadError(null);
    } catch (err) {
      setLoadError(err);
    } finally {
      setLoading(false);
    }
  }, [pageId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // Let each module paint independently. A failing feed must not empty unrelated sections.
  const [moduleData, setModuleData] = useState<ModuleData>({});
  const [missingFeeds, setMissingFeeds] = useState<string[]>([]);
  useEffect(() => {
    let alive = true;
    function load<K extends keyof ModuleData>(key: K, request: Promise<ModuleData[K]>) {
      request.then((data) => {
        if (alive) setModuleData((prev) => ({ ...prev, [key]: data }));
      }).catch(() => {
        if (alive) setMissingFeeds((prev) => [...prev, key]);
      });
    }
    load("collections", getCollections());
    load("exhibitions", getExhibitions());
    load("news", getNewsPayload());
    load("foundation", getFoundation());
    load("products", getFeaturedProducts());
    return () => { alive = false; };
  }, []);

  // ----------------------------------------------------------- editing ---
  const commit = useCallback((next: LocalSection[], structural = false) => {
    const now = Date.now();
    // Coalesce rapid-fire edits (typing) into one undo step; structural
    // actions always record their own step.
    if (structural || now - lastHistoryPush.current > 600) {
      undoStack.current = [...undoStack.current.slice(-99), JSON.stringify(sectionsRef.current)];
      lastHistoryPush.current = structural ? 0 : now;
    }
    redoStack.current = [];
    setSections(next);
    setHistoryTick((t) => t + 1);
  }, []);

  const restoreFromJson = useCallback((json: string) => {
    const restored = JSON.parse(json) as LocalSection[];
    lastHistoryPush.current = 0;
    setSections(restored);
    setSelectedUid((uid) => restored.some((section) => section.uid === uid) ? uid : restored[0]?.uid ?? null);
  }, []);

  const undo = useCallback(() => {
    const previous = undoStack.current[undoStack.current.length - 1];
    if (previous === undefined) return;
    undoStack.current = undoStack.current.slice(0, -1);
    redoStack.current = [...redoStack.current, JSON.stringify(sectionsRef.current)];
    restoreFromJson(previous);
    setHistoryTick((t) => t + 1);
  }, [restoreFromJson]);

  const redo = useCallback(() => {
    const next = redoStack.current[redoStack.current.length - 1];
    if (next === undefined) return;
    redoStack.current = redoStack.current.slice(0, -1);
    undoStack.current = [...undoStack.current, JSON.stringify(sectionsRef.current)];
    restoreFromJson(next);
    setHistoryTick((t) => t + 1);
  }, [restoreFromJson]);

  // Shared by the editor window and keydowns forwarded from inside
  // the centre preview iframe (focus there would otherwise swallow undo).
  const onEditorKeyDown = useCallback(
    (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod || e.key.toLowerCase() !== "z") return;
      const target = e.target as HTMLElement | null;
      // Let text fields keep their native undo.
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
    },
    [undo, redo],
  );

  useEffect(() => {
    window.addEventListener("keydown", onEditorKeyDown);
    return () => window.removeEventListener("keydown", onEditorKeyDown);
  }, [onEditorKeyDown]);

  const updateSection = useCallback(
    (uid: string, patch: Partial<LocalSection>, structural = false) => {
      commit(
        sectionsRef.current.map((section) => (section.uid === uid ? { ...section, ...patch } : section)),
        structural,
      );
    },
    [commit],
  );

  // -------------------------------------------------------------- save ---
  // Selecting from the Sections list also brings the section into view
  // in the canvas preview (owner request) — selection alone left users
  // hunting for where the section sits on a long page. NOTE: this hook
  // must stay ABOVE the loading/error early returns below — when it
  // sat below them, the loading → loaded transition changed the hook
  // count and React threw "Rendered more hooks than during the
  // previous render", blanking the editor (fixed 2026-11-20).
  const [scrollRequest, setScrollRequest] = useState<{ uid: string; nonce: number } | null>(null);
  const selectAndScroll = useCallback((uid: string) => {
    if (inspector.current) inspector.current.scrollTop = 0;
    setSelectedUid(uid);
    setScrollRequest({ uid, nonce: Date.now() });
  }, []);

  const save = useCallback(async (): Promise<boolean> => {
    if (!canEdit || savingRef.current) return false;
    savingRef.current = true;
    setSaveState("saving");
    setSaveError(null);
    try {
      const payload = toPayload(sectionsRef.current);
      const sentJson = JSON.stringify(payload);
      const result = await pagesApi.saveDraft(
        pageId,
        revisionRef.current,
        versionRef.current,
        payload,
      );
      // The version always advances to what the server acknowledged…
      setSavedVersion(result.version);
      setPage((current) => current && { ...current, hasUnpublishedChanges: true });
      setPublishNotice(null);
      revisionRef.current = result.revisionId;
      if (JSON.stringify(toPayload(sectionsRef.current)) === sentJson) {
        // …and when nothing newer was typed during the flight, adopt the
        // server's returned sections (picks up server-side sanitisation).
        // Preserve uids by position so selection/history stay meaningful.
        const local = toLocal(result);
        setSections((current) =>
          local.map((section, index) => ({ ...section, uid: current[index]?.uid ?? section.uid })),
        );
        setBaselineJson(JSON.stringify(toPayload(local)));
        setSaveState("saved");
        setSavedAt(new Date().toLocaleTimeString());
      } else {
        // The admin kept editing while this save was in flight: never
        // clobber the newer local state with the older snapshot. The
        // server truth is now the payload we sent — record it as the
        // baseline and stay "unsaved"; the autosave cycle persists the
        // newer state next.
        setBaselineJson(JSON.stringify(toPayload(toLocal(result))));
        setSaveState("unsaved");
      }
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setSaveState("conflict");
      } else {
        setSaveState("error");
        setSaveError(err);
      }
      return false;
    } finally {
      savingRef.current = false;
    }
  }, [pageId, canEdit]);

  // Autosave: 2s after changes settle.
  useEffect(() => {
    if (!dirty || saveState === "conflict" || savingRef.current || publishBusy) return;
    setSaveState((state) => (state === "saving" ? state : "unsaved"));
    const timer = setTimeout(() => {
      void save();
    }, 2000);
    return () => clearTimeout(timer);
  }, [dirty, payloadJson, save, saveState === "conflict", savedVersion, publishBusy]);

  // Unsaved-changes guards: tab close + in-app navigation.
  useEffect(() => {
    if (!dirty && !uploading) {
      setNavigationGuard(null);
      return;
    }
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    setNavigationGuard(() => window.confirm("You have unsaved changes in the page editor. Leave without saving?"));
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      setNavigationGuard(null);
    };
  }, [dirty, uploading]);

  // ----------------------------------------------------------- actions ---
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const onDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const from = sections.findIndex((s) => s.uid === active.id);
    const to = sections.findIndex((s) => s.uid === over.id);
    if (from < 0 || to < 0) return;
    commit(moveIndex(sections, from, to - from), true);
  };

  const moveOnCanvas = (uid: string, target: string, after: boolean) => {
    const from = sections.findIndex((s) => s.uid === uid);
    const remaining = sections.filter((s) => s.uid !== uid);
    const index = remaining.findIndex((s) => s.uid === target);
    if (from < 0 || index < 0) return;
    const to = index + Number(after);
    if (from === to) return;
    remaining.splice(to, 0, sections[from]);
    commit(remaining, true);
    selectAndScroll(uid);
  };

  const editFromCanvas = (uid: string, text?: string) => {
    setSelectedUid(uid);
    const section = sections.find((s) => s.uid === uid);
    if (!section || !canEdit) return;
    const fields = SECTION_SPECS[section.type]?.fields ?? [];
    const matches = fields.filter((field) =>
      text && (field.kind === "text" || field.kind === "textarea") &&
      getPath(section.config, field.path)?.trim() === text
    );
    requestAnimationFrame(() => {
      const panel = inspector.current;
      if (!panel) return;
      panel.scrollTop = 0;
      if (matches.length !== 1) return;
      const control = panel.querySelector<HTMLInputElement | HTMLTextAreaElement>(
        `[data-field="${window.CSS.escape(matches[0].path)}"] input, [data-field="${window.CSS.escape(matches[0].path)}"] textarea`
      );
      control?.focus({ preventScroll: true });
      control?.scrollIntoView({ block: "nearest" });
      control?.select();
    });
  };

  const addSection = (type: string) => {
    const spec = SECTION_SPECS[type];
    const fresh: LocalSection = {
      uid: nextUid(),
      id: null,
      type,
      isVisible: true,
      config: spec ? spec.defaultConfig() : {},
      design: null,
    };
    const index = selectedUid ? sections.findIndex((s) => s.uid === selectedUid) : -1;
    const next = [...sections];
    next.splice(index >= 0 ? index + 1 : next.length, 0, fresh);
    commit(next, true);
    selectAndScroll(fresh.uid);
    if (type === "canvas") { setShowFields(true); setLayerId(null); }
    setLibraryOpen(false);
  };

  const duplicateSection = (uid: string) => {
    const index = sections.findIndex((s) => s.uid === uid);
    if (index < 0) return;
    const source = sections[index];
    const copy: LocalSection = {
      ...source,
      uid: nextUid(),
      id: null,
      config: structuredClone(source.config),
      design: source.design ? structuredClone(source.design) : null,
    };
    const next = [...sections];
    next.splice(index + 1, 0, copy);
    commit(next, true);
    selectAndScroll(copy.uid);
  };

  const replaceImage = (target: NonNullable<typeof picker>, asset: MediaAsset) => {
    const section = sectionsRef.current.find((s) => s.uid === target.uid);
    if (section?.type === "canvas" && target.path === "new") {
      if (section.config.layers.length >= 60) {
        setImageError(new Error("This canvas already has 60 layers. Remove one before adding another."));
        return;
      }
      const layer = createLayer("image", section.config.layers.length);
      layer.image = { url: asset.urls.master, alt: asset.altText ?? "" };
      updateSection(section.uid, { config: { ...section.config, layers: [...section.config.layers, layer] } }, true);
      setLayerId(layer.id);
      return;
    }
    const old = getPath(section?.config, target.path);
    if (!section || !old || old.url !== target.url || (target.layerId && getPath(section.config, target.path.replace(/image$/, "id")) !== target.layerId)) {
      setImageError(new Error("The image changed while uploading. Select it again from the media library."));
      return;
    }
    const image = { url: asset.urls.master, alt: asset.altText ?? old.alt ?? "" };
    updateSection(target.uid, { config: setPath(section.config, target.path, image) }, true);
  };

  const actions: CanvasActions = {
    board(uid) {
      return {
        device,
        selected: selectedUid === uid ? layerId : null,
        select(id) {
          setSelectedUid(uid);
          setLayerId(id);

        },
        patch(id, changes, structural) {
          const section = sectionsRef.current.find((s) => s.uid === uid);
          if (!section) return;
          const layers = section.config.layers.map((layer: Layer) => layer.id === id ? { ...layer, ...changes } : layer);
          updateSection(uid, { config: { ...section.config, layers } }, structural);
        },
        image(id, file) {
          if (id === null) {
            setSelectedUid(uid);
            actions.image(uid, "new", file);
            return;
          }
          const section = sectionsRef.current.find((s) => s.uid === uid);
          const index = section?.config.layers.findIndex((layer: Layer) => layer.id === id);
          if (index >= 0) actions.image(uid, `layers.${index}.image`, file);
        },
      };
    },
    text(uid, path, value) {
      const section = sectionsRef.current.find((s) => s.uid === uid);
      if (!section || typeof getPath(section.config, path) !== "string") return;
      updateSection(uid, { config: setPath(section.config, path, value) });
    },
    move(uid, path, position) {
      const section = sectionsRef.current.find((s) => s.uid === uid);
      if (!section) return;
      const design = { ...section.design };
      const positions = { ...design.positions };
      const item = { ...positions[path] };
      if (position) item[device] = position;
      else delete item[device];
      if (Object.keys(item).length) positions[path] = item;
      else delete positions[path];
      if (Object.keys(positions).length) design.positions = positions;
      else delete design.positions;
      updateSection(uid, { design: Object.keys(design).length ? design : null }, true);
    },
    async image(uid, path, file) {
      if (uploading) return;
      setImageError(null);
      const section = sectionsRef.current.find((s) => s.uid === uid);
      const target = { uid, path, url: getPath(section?.config, path)?.url,
        layerId: section?.type === "canvas" ? getPath(section.config, path.replace(/image$/, "id")) : undefined };
      if (!file) {
        if (!hasPermission("media.read")) {
          setImageError(new Error("You need media library access to select a replacement."));
          return;
        }
        setPicker(target);
        return;
      }
      if (!hasPermission("media.create") || !file.type.startsWith("image/")) {
        setImageError(new Error("Choose an image file with an account that can upload media."));
        return;
      }
      setUploading(true);
      try {
        replaceImage(target, await mediaApi.upload(file));
      } catch (err) {
        setImageError(err);
      } finally {
        setUploading(false);
      }
    },
  };

  const confirmPublish = async () => {
    setPublishBusy(true);
    try {
      if (dirty) {
        const ok = await save();
        if (!ok) {
          setPublishOpen(false);
          return;
        }
      }
      const updated = await pagesApi.publish(pageId);
      setPage(updated);
      await loadAll();
      setPublishNotice(`Published at ${new Date().toLocaleTimeString()}.`);
      setPublishOpen(false);
    } catch (err) {
      setSaveError(err);
      setSaveState("error");
      setPublishOpen(false);
    } finally {
      setPublishBusy(false);
    }
  };

  // ------------------------------------------------------------- render --
  if (loading) return <Spinner label="Loading the editor…" />;
  if (loadError || !page) {
    return (
      <div className="mx-auto max-w-xl space-y-4">
        <ErrorBox error={loadError ?? new Error("Page not found.")} />
        <Btn onClick={() => void loadAll()}>Retry</Btn>
      </div>
    );
  }

  const selected = sections.find((s) => s.uid === selectedUid) ?? null;
  const selectedSpec = selected ? SECTION_SPECS[selected.type] : null;
  const library = SECTION_TYPES.filter((type) => {
    const { name, description } = SECTION_SPECS[type];
    return (name + " " + description).toLowerCase().includes(search.trim().toLowerCase());
  });
  const canUndo = undoStack.current.length > 0;
  const canRedo = redoStack.current.length > 0;
  void historyTick;

  const saveStatusText =
    saveState === "saving"
      ? "Saving…"
      : saveState === "conflict"
        ? "Conflict — this page changed elsewhere"
        : saveState === "error"
          ? "Save failed"
          : dirty
            ? "Unsaved changes"
            : savedAt
              ? `Saved ${savedAt}`
              : canEdit ? "Autosave on" : "Read only";

  return (
    <div className="space-y-3">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-2">
        <Link
          to="/admin/pages"
          className="inline-flex items-center gap-1 rounded-sm px-2 py-1.5 text-sm text-muted-foreground hover:bg-secondary hover:text-foreground"
          onClick={(e) => {
            if ((dirty || uploading) && !window.confirm("You have unsaved changes. Leave without saving?")) e.preventDefault();
          }}
        >
          <ArrowLeft size={15} /> Pages
        </Link>
        <h1 className="font-display text-2xl tracking-wide">{page.title}</h1>
        <Badge tone="dark">{page.status}</Badge>
        {page.hasUnpublishedChanges && <Badge tone="accent">Unpublished changes</Badge>}
        <span className="font-mono text-xs text-muted-foreground">{pagePath(page.slug)}</span>

        <div className="flex-1" />

        <span role="status" className={cx("text-xs", saveState === "conflict" || saveState === "error" ? "font-medium text-destructive" : "text-muted-foreground")}>
          {saveStatusText}
        </span>
        {canEdit && <Btn size="sm" onClick={() => void save()} disabled={!dirty || saveState === "saving" || saveState === "conflict"}>
          Save draft
        </Btn>}
        <div className="flex rounded-sm border border-border">
          <button type="button" className="p-1.5 hover:bg-secondary disabled:opacity-30" onClick={undo} disabled={!canUndo} aria-label="Undo">
            <Undo2 size={15} />
          </button>
          <button type="button" className="p-1.5 hover:bg-secondary disabled:opacity-30" onClick={redo} disabled={!canRedo} aria-label="Redo">
            <Redo2 size={15} />
          </button>
        </div>
        <div className="flex rounded-sm border border-border" role="group" aria-label="Preview width">
          {(
            [
              ["desktop", Monitor, "Desktop width"],
              ["tablet", Tablet, "Tablet width (768px)"],
              ["mobile", Smartphone, "Mobile width (390px)"],
            ] as Array<[Device, typeof Monitor, string]>
          ).map(([value, Icon, label]) => (
            <button
              key={value}
              type="button"
              aria-label={label}
              aria-pressed={device === value}
              className={cx("p-1.5", device === value ? "bg-primary text-primary-foreground" : "hover:bg-secondary")}
              onClick={() => setDevice(value)} title={label}
            >
              <Icon size={15} />
            </button>
          ))}
        </div>
        {canEdit && <Btn size="sm" onClick={() => setMetaOpen((v) => !v)} aria-expanded={metaOpen}>
          Page settings
        </Btn>}
        <Btn size="sm" onClick={() => setPreview(true)}>
          Preview draft
        </Btn>
        <Btn size="sm" onClick={() => setRevisionsOpen(true)}>
          <History size={14} /> Revisions
        </Btn>
        {hasPermission("cms.pages.publish") && <Btn size="sm" variant="accent" disabled={uploading || saveState === "conflict" || saveState === "saving"} onClick={() => setPublishOpen(true)}>
          <Send size={14} /> Publish
        </Btn>}
      </div>

      {missingFeeds.length > 0 && <Notice tone="warn">Preview data unavailable for {missingFeeds.join(", ")}. Other content is still editable.</Notice>}
      <ErrorBox error={imageError} />
      {uploading && <Notice>Uploading image…</Notice>}
      {publishNotice && <Notice>{publishNotice}</Notice>}
      <ErrorBox error={saveState === "error" ? saveError : null} />

      {saveState === "conflict" && (
        <div className="flex flex-wrap items-center gap-3 rounded-sm border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm" role="alert">
          <span>
            <strong>This page changed elsewhere.</strong> Your draft is based on an older version, so saving would
            overwrite newer work. Reload the draft to continue — your unsaved edits here will be discarded.
          </span>
          <Btn size="sm" variant="danger" onClick={() => void loadAll()}>
            Reload draft
          </Btn>
        </div>
      )}

      {metaOpen && (
        <MetadataPanel
          page={page}
          onSaved={(updated) => {
            setPage(updated);
            void pagesApi.list().then((d) => setAllPages(d.items)).catch(() => undefined);
          }}
        />
      )}

      {canEdit && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card px-3 py-2">
          <Btn size="sm" onClick={() => setShowSections(!showSections)} aria-expanded={showSections}>
            {showSections ? "Hide sections" : "Sections"} ({sections.length})
          </Btn>
          <Btn size="sm" aria-expanded={showFields} onClick={() => setShowFields(!showFields)}>
            {showFields ? "Hide fields" : "Show fields"}
          </Btn>
          <Btn size="sm" variant="accent" onClick={() => { setSearch(""); setLibraryOpen(true); }}>
            <Plus size={14} /> Add section
          </Btn>
          <Btn size="sm" onClick={() => addSection("canvas")}><Plus size={14}/> Freeform canvas</Btn>
          <span className="text-xs text-muted-foreground">Click to edit · Drag to move · Drop a photo to replace it</span>
        </div>
      )}
      <div className="flex flex-col items-start gap-3 lg:flex-row">
        {/* Navigator */}
        {canEdit && showSections && <div className="w-full shrink-0 rounded-lg border border-border bg-card lg:sticky lg:top-[4.25rem] lg:w-60">
          <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
            <SortableContext items={sections.map((s) => s.uid)} strategy={verticalListSortingStrategy}>
              <ul className="max-h-[calc(100vh-13rem)] overflow-y-auto p-1.5" aria-label="Page sections">
                {sections.map((section) => (
                  <NavigatorItem
                    key={section.uid}
                    section={section}
                    selected={section.uid === selectedUid}
                    onSelect={() => selectAndScroll(section.uid)}
                    onToggleVisible={() => updateSection(section.uid, { isVisible: !section.isVisible }, true)}
                    onDuplicate={() => duplicateSection(section.uid)}
                    onDelete={() => {
                      commit(removeIndex(sections, sections.findIndex((s) => s.uid === section.uid)), true);
                      if (selectedUid === section.uid) setSelectedUid(null);
                    }}
                  />
                ))}
                {sections.length === 0 && (
                  <li className="px-2 py-6 text-center text-sm text-muted-foreground">
                    No sections yet — add one to begin.
                  </li>
                )}
              </ul>
            </SortableContext>
          </DndContext>
        </div>}

        <div className="sticky top-16 z-10 w-full min-w-0 rounded-lg border border-border bg-secondary p-2 lg:flex-1">
          <div className="h-[44vh] lg:h-[calc(100vh-15rem)] lg:min-h-[400px]">
            <PagePreview
              slug={page.slug}
              title={page.title}
              sections={sections}
              moduleData={moduleData}
              device={device}
              selectable
              actions={canEdit ? actions : undefined}
              selectedUid={selectedUid}
              onSelectSection={editFromCanvas}
              onMoveSection={canEdit ? moveOnCanvas : undefined}
              scrollRequest={scrollRequest}
              onPreviewKeyDown={onEditorKeyDown}
            />
          </div>
        </div>

        {/* Inspector */}
        {canEdit && showFields && <div
          ref={inspector}
          className="relative w-full shrink-0 overflow-y-auto rounded-lg lg:sticky lg:top-[4.25rem] lg:max-h-[calc(100vh-5.5rem)] lg:w-[var(--panel-width)] border border-border bg-card"
          style={{ "--panel-width": inspectorWidth + "px" } as React.CSSProperties}
        >
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize inspector (double-click to reset)"
            title="Drag to resize the inspector — double-click to reset"
            className="group absolute hidden lg:block inset-y-0 left-0 z-10 w-2 cursor-col-resize touch-none"
            onPointerDown={onInspectorDragStart}
            onPointerMove={onInspectorDragMove}
            onPointerUp={onInspectorDragEnd}
            onPointerCancel={onInspectorDragEnd}
            onDoubleClick={resetInspectorWidth}
          >
            <span className="absolute inset-y-0 left-0 w-0.5 bg-transparent transition-colors group-hover:bg-accent" />
          </div>
          <div className="border-b border-border px-4 py-2.5">
            <h2 className="font-mono text-[0.62rem] tracking-[0.18em] uppercase text-muted-foreground">Edit section</h2>
          </div>
          {selected && selectedSpec ? (
            <div key={selected.uid} className="space-y-4 px-4 py-4">
              <div>
                <p className="font-display text-lg tracking-wide">{selectedSpec.name}</p>
                <p className="text-xs text-muted-foreground">{selectedSpec.description}</p>
              </div>
              <div className="flex items-center justify-between rounded-sm bg-secondary/50 px-3 py-2">
                <span className="text-sm">Visible on the site</span>
                <Switch
                  checked={selected.isVisible}
                  onChange={(next) => updateSection(selected.uid, { isVisible: next }, true)}
                  label="Section visible"
                />
              </div>
              {selected.type === "canvas" && <BoardPanel board={selected.config as Board} edit={actions.board(selected.uid)}
                change={(config, structural) => updateSection(selected.uid, { config }, structural)}
                addImage={() => actions.image(selected.uid, "new")}
                destinations={sections.flatMap((s, i) => s.type === "canvas" && s !== selected && s.config.layers.length < 60
                  ? [{ uid: s.uid, name: "Canvas in section " + (i + 1) }] : [])}
                transfer={(id, to) => {
                  const layer = selected.config.layers.find((item: Layer) => item.id === id);
                  if (!layer) return;
                  const moved = { ...layer, id: crypto.randomUUID() };
                  commit(sections.map((s) => {
                    if (s === selected) return { ...s, config: { ...s.config, layers: s.config.layers.filter((item: Layer) => item.id !== id) } };
                    if (s.uid === to) return { ...s, config: { ...s.config, layers: [...s.config.layers, moved] } };
                    return s;
                  }), true);
                  selectAndScroll(to);
                  setLayerId(moved.id);
                }} />}
              {selectedSpec.note && <Notice tone="warn">{selectedSpec.note}</Notice>}
              {selectedSpec.moduleLink && (
                <Link
                  to={selectedSpec.moduleLink.to}
                  onClick={(e) => {
                    if (!confirmNavigation()) e.preventDefault();
                  }}
                  className="flex items-center justify-center gap-2 rounded-sm bg-primary px-3 py-2 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-90"
                >
                  Edit the records in {selectedSpec.moduleLink.label}
                  <ArrowRight size={14} />
                </Link>
              )}
              {selectedSpec.fields.filter(({ path }) => {
                if (selected.type !== "hero") return true;
                if (page.slug === "shop" || page.slug === "news") return ["eyebrow", "heading"].includes(path);
                if (selected.config.variant === "fullscreen") return path !== "heading";
                return ["variant", "eyebrow", "heading"].includes(path) ||
                  (path === "backgroundImage" && selected.config.variant === "page-banner");
              }).map((field) => (
                <div key={field.path} data-field={field.path}>
                  <FieldRenderer
                    spec={field}
                    root={selected.config}
                    ctx={{ pages: allPages, sectionType: selected.type, sectionConfig: selected.config }}
                    onChange={(nextConfig) => updateSection(selected.uid, { config: nextConfig })}
                  />
                </div>
              ))}
              {selected.type !== "canvas" && <details className="rounded-sm border border-border p-3">
                <summary className="cursor-pointer text-sm font-medium">Design options</summary>
                <div className="space-y-3">
                  {DESIGN_FIELDS.map((field) => (
                    <FieldRenderer
                      key={field.path}
                      spec={field}
                      root={selected.design ?? {}}
                      ctx={{ pages: allPages }}
                      onChange={(nextDesign) => {
                        const clean = Object.fromEntries(
                          Object.entries(nextDesign).filter(([, v]) => v !== undefined),
                        );
                        updateSection(selected.uid, {
                          design: Object.keys(clean).length > 0 ? clean : null,
                        });
                      }}
                    />
                  ))}
                </div>
              </details>}
            </div>
          ) : (
            <p className="px-4 py-6 text-sm text-muted-foreground">
              Select a section in the list or on the canvas to edit its properties.
            </p>
          )}
        </div>}
      </div>

      {/* Section library */}
      <Modal open={libraryOpen} onClose={() => setLibraryOpen(false)} title="Add a section" wide>
        <input type="search" aria-label="Find a section" placeholder="Find a section, e.g. gallery" className={cx(inputCls, "mb-3")}
          value={search} onChange={(e) => setSearch(e.target.value)} />
        {library.length === 0 && <p>No matching sections. Try another word.</p>}
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {library.map((type) => {
            const spec = SECTION_SPECS[type];
            return (
              <button
                key={type}
                type="button"
                onClick={() => addSection(type)}
                className="rounded-sm border border-border bg-card p-3 text-left hover:border-accent/60 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <p className="font-medium">{spec.name}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">{spec.description}</p>
              </button>
            );
          })}
        </div>
      </Modal>

      {picker && <MediaPicker open onClose={() => setPicker(null)} onPick={(asset) => {
        replaceImage(picker, asset);
        setPicker(null);
      }} />}
      <Modal open={preview} onClose={() => setPreview(false)} title="Draft preview" wide>
        {preview && (
          <div className="h-[72vh] rounded-lg bg-secondary p-2">
            <PagePreview slug={page.slug} title={page.title} sections={sections} moduleData={moduleData} device={device} />
          </div>
        )}
      </Modal>

      {/* Publish confirm */}
      <ConfirmDialog
        open={publishOpen}
        title="Publish page"
        confirmLabel="Publish"
        busy={publishBusy}
        body={
          <p>
            Publish <strong>{page.title}</strong> now? The current draft becomes the live page at{" "}
            <span className="font-mono text-xs">{pagePath(page.slug)}</span>
            {dirty ? " (your unsaved edits are saved first)" : ""}.
          </p>
        }
        onConfirm={() => void confirmPublish()}
        onCancel={() => setPublishOpen(false)}
      />

      {/* Revisions drawer */}
      {revisionsOpen && (
        <RevisionsDrawer
          pageId={pageId}
          onClose={() => setRevisionsOpen(false)}
          onRolledBack={() => {
            setRevisionsOpen(false);
            void loadAll();
          }}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Navigator item (sortable)
// ---------------------------------------------------------------------------

function NavigatorItem({
  section,
  selected,
  onSelect,
  onToggleVisible,
  onDuplicate,
  onDelete,
}: {
  section: LocalSection;
  selected: boolean;
  onSelect: () => void;
  onToggleVisible: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: section.uid });
  const spec = SECTION_SPECS[section.type];
  const summary = sectionSummary(section.config);

  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={cx(
        "mb-1 flex items-center gap-1 rounded-sm border px-1.5 py-1.5",
        selected ? "border-accent bg-background" : "border-transparent hover:bg-secondary/60",
        isDragging && "z-10 opacity-70 shadow",
        !section.isVisible && "opacity-60",
      )}
    >
      <button
        type="button"
        className="touch-none cursor-grab rounded-sm p-1 text-muted-foreground hover:bg-secondary active:cursor-grabbing"
        aria-label={`Drag to reorder ${spec?.name ?? section.type}`}
        {...attributes}
        {...listeners}
      >
        <GripVertical size={15} />
      </button>
      <button type="button" className="min-w-0 flex-1 text-left" onClick={onSelect} aria-current={selected}>
        <span className="block truncate text-sm font-medium">{spec?.name ?? section.type}</span>
        {summary && <span className="block truncate text-xs text-muted-foreground">{summary}</span>}
      </button>
      <button
        type="button"
        className="rounded-sm p-1 text-muted-foreground hover:bg-secondary"
        onClick={onToggleVisible}
        aria-label={section.isVisible ? `Hide ${spec?.name ?? section.type}` : `Show ${spec?.name ?? section.type}`}
        aria-pressed={section.isVisible}
      >
        {section.isVisible ? <Eye size={14} /> : <EyeOff size={14} />}
      </button>
      <button
        type="button"
        className="rounded-sm p-1 text-muted-foreground hover:bg-secondary"
        onClick={onDuplicate}
        aria-label={`Duplicate ${spec?.name ?? section.type}`}
      >
        <Copy size={14} />
      </button>
      <button
        type="button"
        className="rounded-sm p-1 text-muted-foreground hover:bg-secondary hover:text-destructive"
        onClick={onDelete}
        aria-label={`Delete ${spec?.name ?? section.type}`}
      >
        <Trash2 size={14} />
      </button>
    </li>
  );
}

// ---------------------------------------------------------------------------
// Metadata panel (title / slug / SEO) — saved separately via PATCH
// ---------------------------------------------------------------------------

function MetadataPanel({ page, onSaved }: { page: PageAdmin; onSaved: (page: PageAdmin) => void }) {
  const [title, setTitle] = useState(page.title);
  const [slug, setSlug] = useState(page.slug);
  const [seoTitle, setSeoTitle] = useState(page.seoTitle ?? "");
  const [metaDescription, setMetaDescription] = useState(page.metaDescription ?? "");
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setTitle(page.title);
    setSlug(page.slug);
    setSeoTitle(page.seoTitle ?? "");
    setMetaDescription(page.metaDescription ?? "");
  }, [page]);

  const save = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const patch: Record<string, unknown> = {
        title: title.trim(),
        seoTitle: seoTitle.trim() === "" ? null : seoTitle.trim(),
        metaDescription: metaDescription.trim() === "" ? null : metaDescription.trim(),
      };
      if (!page.isSystem && slug.trim() !== page.slug) patch.slug = slug.trim();
      const updated = await pagesApi.update(page.id, patch);
      onSaved(updated);
      setNotice("Page settings saved.");
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="Page settings" className="rounded-sm border border-border bg-card px-4 py-4">
      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
        <Field label="Page title">
          <input className={inputCls} value={title} onChange={(e) => setTitle(e.target.value)} />
        </Field>
        <Field label="Slug" hint={page.isSystem ? "System page slugs are locked." : undefined}>
          <input className={inputCls} value={slug} onChange={(e) => setSlug(e.target.value)} disabled={page.isSystem} />
        </Field>
        <Field label="SEO title">
          <input className={inputCls} value={seoTitle} onChange={(e) => setSeoTitle(e.target.value)} />
        </Field>
        <Field label="Meta description">
          <input className={inputCls} value={metaDescription} onChange={(e) => setMetaDescription(e.target.value)} />
        </Field>
      </div>
      <div className="mt-3 flex items-center gap-3">
        <Btn size="sm" variant="accent" onClick={() => void save()} disabled={busy}>
          {busy ? "Saving…" : "Save page settings"}
        </Btn>
        {notice && <span className="text-sm text-muted-foreground">{notice}</span>}
      </div>
      <div className="mt-2">
        <ErrorBox error={error} />
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Revisions drawer
// ---------------------------------------------------------------------------

function RevisionsDrawer({
  pageId,
  onClose,
  onRolledBack,
}: {
  pageId: number;
  onClose: () => void;
  onRolledBack: () => void;
}) {
  const { hasPermission } = useAuth();
  const [revisions, setRevisions] = useState<Revision[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [rollingBack, setRollingBack] = useState<Revision | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    pagesApi
      .revisions(pageId)
      .then((data) => setRevisions(data.items))
      .catch((err) => setError(err));
  }, [pageId]);

  const confirmRollback = async () => {
    if (!rollingBack) return;
    setBusy(true);
    try {
      await pagesApi.rollback(pageId, rollingBack.id);
      setRollingBack(null);
      onRolledBack();
    } catch (err) {
      setError(err);
      setRollingBack(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-y-0 right-0 z-40 flex w-96 max-w-[92vw] flex-col border-l border-border bg-background shadow-xl" role="dialog" aria-label="Revisions">
      <div className="flex items-center justify-between border-b border-border px-4 py-3">
        <h2 className="font-display text-lg tracking-wide">Revisions</h2>
        <Btn size="sm" variant="ghost" onClick={onClose}>
          Close
        </Btn>
      </div>
      <div className="flex-1 space-y-2 overflow-y-auto px-4 py-3">
        <ErrorBox error={error} />
        {revisions === null ? (
          <Spinner label="Loading revisions…" />
        ) : revisions.length === 0 ? (
          <p className="text-sm text-muted-foreground">No revisions yet.</p>
        ) : (
          revisions.map((revision) => (
            <div key={revision.id} className="rounded-sm border border-border bg-card px-3 py-2.5">
              <div className="flex items-center gap-2">
                <span className="font-medium">Revision {revision.revisionNo}</span>
                {revision.isPublished && <Badge tone="dark">Published</Badge>}
                {revision.isDraft && <Badge tone="accent">Current draft</Badge>}
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                {revision.sectionCount} section(s) · {formatDateTime(revision.createdAt)}
                {revision.label ? ` · ${revision.label}` : ""}
              </p>
              {hasPermission("cms.pages.restore") && !revision.isPublished && !revision.isDraft && (
                <Btn size="sm" className="mt-2" onClick={() => setRollingBack(revision)}>
                  Roll back to this revision
                </Btn>
              )}
            </div>
          ))
        )}
        <p className="text-xs text-muted-foreground">
          Rolling back republishes the chosen revision and starts a fresh draft from it.
        </p>
      </div>
      <ConfirmDialog
        open={rollingBack !== null}
        title="Roll back page"
        confirmLabel="Roll back"
        danger
        busy={busy}
        body={
          <p>
            Publish revision {rollingBack?.revisionNo} again and replace the current draft with a copy of it? The
            current live revision stays in the history.
          </p>
        }
        onConfirm={() => void confirmRollback()}
        onCancel={() => setRollingBack(null)}
      />
    </div>
  );
}
