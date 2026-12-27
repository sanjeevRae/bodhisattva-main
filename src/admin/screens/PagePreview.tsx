/**
 * PagePreview — accurate device preview for the PageEditor canvas and
 * the draft-preview modal.
 *
 * Why an iframe: constraining a div to 390px does NOT make the page
 * render as a phone. Tailwind breakpoints, vw/vh units, h-screen
 * heroes, fixed/sticky chrome and the placed-image device rules all
 * key off the real viewport, which in the editor is Meena's wide
 * desktop window. Rendering the real public page (Nav, page wrapper,
 * every draft section together through PageRenderer, Footer) into a
 * same-origin iframe whose width is the true device width
 * (1440 / 768 / 390) makes the preview match the public page at that
 * device, while the frame scrolls internally like a real browser.
 * Presentation matches the original editor canvas (Meena, 2026-12-27:
 * "like the previous but the preview like now"): no caption or device
 * chrome — the frame fills the centre panel's height edge-to-edge
 * (desktop also fills its width), so the iframe's internal height is
 * derived from the panel aspect (panelHeight / scale) rather than a
 * fixed 900/1024/844 box scaled down with empty space below. vh units
 * therefore match the visible frame, like a taller real viewport.
 *
 * The iframe gets its own React root (MemoryRouter at the page's
 * public path, so Nav active/hero states are correct) and cloned
 * copies of the app stylesheets, kept in sync by a MutationObserver
 * (Vite injects/updates <style> nodes in dev). Live draft edits
 * re-render the same root, so scroll position and Nav state survive
 * typing in the inspector.
 *
 * Safety: the preview uses the inert PreviewCustomerProvider (no
 * session/cart fetches, mutations are no-ops), link clicks and form
 * submits are captured and prevented, and in selectable (canvas)
 * mode section content is `inert` so clicks only select the section.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { motion, MotionConfig } from "motion/react";
import { Search, ShoppingBag } from "lucide-react";
import Footer from "../../app/components/Footer";
import Nav from "../../app/components/Nav";
import NewsArchive from "../../app/components/NewsArchive";
import PageRenderer, { HeroSection } from "../../app/components/PageRenderer";
import type { CmsPage, ModuleData } from "../../app/lib/api";
import { PreviewCustomerProvider } from "../../app/lib/customer";
import { SECTION_SPECS } from "../field-specs";
import { cx } from "../ui";

export type PreviewDevice = "desktop" | "tablet" | "mobile";

export const DEVICE_VIEWPORTS: Record<PreviewDevice, { width: number; height: number; label: string }> = {
  desktop: { width: 1440, height: 900, label: "Desktop" },
  tablet: { width: 768, height: 1024, label: "Tablet" },
  mobile: { width: 390, height: 844, label: "Mobile" },
};

export interface PreviewSection {
  uid: string;
  type: string;
  isVisible: boolean;
  config: Record<string, any>;
  design: Record<string, any> | null;
}

export interface PagePreviewProps {
  slug: string;
  title: string;
  sections: PreviewSection[];
  moduleData?: ModuleData;
  device: PreviewDevice;
  /** Canvas mode: click/keyboard selects sections, hidden sections ghost. */
  selectable?: boolean;
  selectedUid?: string | null;
  onSelectSection?: (uid: string) => void;
  /** Scroll the frame to this section whenever `nonce` changes. */
  scrollRequest?: { uid: string; nonce: number } | null;
  /** Forward keydowns from inside the frame (editor undo/redo). */
  onPreviewKeyDown?: (event: KeyboardEvent) => void;
}

// ---------------------------------------------------------------------------
// The public page, rendered inside the iframe document.
// ---------------------------------------------------------------------------

function PreviewDocument({
  slug,
  title,
  sections,
  moduleData,
  selectable,
  selectedUid,
  onSelectSection,
}: Required<Pick<PagePreviewProps, "slug" | "title" | "sections" | "selectable">> &
  Pick<PagePreviewProps, "moduleData" | "selectedUid" | "onSelectSection">) {
  const [dark, setDark] = useState(false);
  const [newsQuery, setNewsQuery] = useState("");
  const rootRef = useRef<HTMLDivElement | null>(null);

  // Dark mode toggles the iframe document's class, exactly as the
  // public Shell toggles its own document.
  useEffect(() => {
    const doc = rootRef.current?.ownerDocument;
    doc?.documentElement.classList.toggle("dark", dark);
  }, [dark]);

  const visibleSections = selectable ? sections : sections.filter((s) => s.isVisible);
  const page: CmsPage = {
    slug,
    title,
    seoTitle: null,
    metaDescription: null,
    sections: visibleSections.map((section, index) => ({
      type: section.type,
      sortOrder: index,
      config: section.config,
      design: section.design,
    })),
  };

  // Page-specific chrome/overrides, mirroring src/app/pages/*.tsx.
  const ptWrapper = ["gallery", "about", "shop", "news"].includes(slug);
  const renderSection = (section: CmsPage["sections"][number]) => {
    if (slug === "foundation" && section.type === "hero") {
      return <HeroSection section={section} bannerClass="h-[56vh] min-h-[400px]" />;
    }
    if (slug === "shop" && section.type === "hero") {
      return (
        <div className="bg-secondary border-b border-border py-20">
          <div className="max-w-screen-xl mx-auto px-6 lg:px-10">
            <p className="font-mono text-[0.6rem] tracking-[0.28em] uppercase text-muted-foreground mb-3">{section.config.eyebrow}</p>
            <div className="flex items-end justify-between">
              <h1 className="font-display text-5xl md:text-6xl font-medium">{section.config.heading}</h1>
              <div className="flex items-center gap-2 ml-4">
                <ShoppingBag size={17} className="text-accent" />
                <span className="font-mono text-sm text-accent font-medium">0</span>
              </div>
            </div>
          </div>
        </div>
      );
    }
    if (slug === "news" && section.type === "hero") {
      return (
        <div className="bg-secondary border-b border-border py-20">
          <div className="max-w-screen-xl mx-auto px-6 lg:px-10">
            <p className="font-mono text-[0.6rem] tracking-[0.28em] uppercase text-muted-foreground mb-3">{section.config.eyebrow}</p>
            <h1 className="font-display text-5xl md:text-6xl font-medium mb-10">{section.config.heading}</h1>
            <div className="relative max-w-2xl">
              <Search size={14} className="absolute left-4 top-1/2 -translate-y-1/2 text-muted-foreground" />
              <input
                type="text"
                value={newsQuery}
                onChange={(e) => setNewsQuery(e.target.value)}
                placeholder="Search by title, outlet, or type…"
                aria-label="Search news"
                className="w-full bg-background border border-border pl-10 pr-5 py-3.5 text-sm font-sans focus:outline-none focus:border-accent focus:ring-1 focus:ring-accent/40 text-foreground placeholder:text-muted-foreground"
              />
            </div>
          </div>
        </div>
      );
    }
    if (slug === "news" && section.type === "news_listing") {
      return <NewsArchive query={newsQuery} onClearQuery={() => setNewsQuery("")} />;
    }
    return undefined;
  };

  const wrapSection = (node: ReactNode, indices: number[]) => {
    const unit = indices.map((i) => visibleSections[i]).filter(Boolean);
    const primary = unit[0];
    if (!primary) return node;
    const selected = unit.find((s) => s.uid === selectedUid) ?? null;
    const hidden = unit.filter((s) => !s.isVisible);
    const labelFor = (s: PreviewSection) => SECTION_SPECS[s.type]?.name ?? s.type;
    return (
      <div
        key={primary.uid}
        data-preview-section-uid={primary.uid}
        data-preview-section-uids={unit.map((s) => s.uid).join(" ")}
        role={selectable ? "button" : undefined}
        tabIndex={selectable ? 0 : undefined}
        aria-label={
          selectable
            ? `Select section: ${unit.map(labelFor).join(" + ")}${hidden.length ? " (hidden)" : ""}`
            : undefined
        }
        aria-pressed={selectable ? Boolean(selected) : undefined}
        className={cx(
          "relative scroll-mt-20",
          selectable && "cursor-pointer focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent",
          selected && "outline outline-2 -outline-offset-2 outline-accent",
        )}
        onClick={(e) => {
          if (!selectable || !onSelectSection) return;
          // Paired contact band: a click inside the form selects the
          // form section, anywhere else the information section. The
          // content is inert in canvas mode, so hit-test the form's
          // rect against the click point instead of e.target.
          const form = e.currentTarget.querySelector("form");
          const rect = form?.getBoundingClientRect();
          const inForm =
            rect !== undefined &&
            e.clientX >= rect.left &&
            e.clientX <= rect.right &&
            e.clientY >= rect.top &&
            e.clientY <= rect.bottom;
          const target = unit.length > 1 && inForm ? unit[1] : primary;
          onSelectSection(target.uid);
        }}
        onKeyDown={(e) => {
          if (!selectable || !onSelectSection) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onSelectSection((selected ?? primary).uid);
          }
        }}
      >
        {selected && (
          <span className="pointer-events-none absolute left-2 top-2 z-20 rounded-sm bg-accent px-2 py-0.5 font-mono text-[0.6rem] tracking-[0.14em] uppercase text-accent-foreground">
            {labelFor(selected)}
          </span>
        )}
        {hidden.map((s, i) => (
          <span
            key={s.uid}
            className="pointer-events-none absolute right-2 z-20 rounded-sm bg-primary px-2 py-0.5 font-mono text-[0.6rem] tracking-[0.14em] uppercase text-primary-foreground"
            style={{ top: 8 + i * 26 }}
          >
            Hidden{unit.length > 1 ? `: ${labelFor(s)}` : ""}
          </span>
        ))}
        <div
          ref={(node) => {
            // Canvas mode: content is inert — clicks land on the
            // wrapper and only select; nothing can navigate, submit,
            // or mutate. Draft preview keeps benign local controls
            // (filters, menu, search) working under the guards below.
            if (node) (node as HTMLElement & { inert: boolean }).inert = selectable;
          }}
          className={cx(hidden.length === unit.length && "opacity-40", hidden.length > 0 && hidden.length < unit.length && "[&>*]:opacity-70")}
        >
          {node}
        </div>
      </div>
    );
  };

  const path = slug === "home" ? "/" : `/${slug}`;
  return (
    <MotionConfig reducedMotion="user">
      {/* Keyed by path: switching the edited page must reset the
          router location so Nav active/hero states follow the slug.
          Edits/device switches keep the same key and preserve state. */}
      <MemoryRouter key={path} initialEntries={[path]}>
        <PreviewCustomerProvider>
          <div
            ref={rootRef}
            className="min-h-screen bg-background text-foreground"
            onClickCapture={(e) => {
              const target = e.target as HTMLElement;
              // Never navigate away from the preview.
              if (target.closest("a")) e.preventDefault();
              if (selectable) return;
              const button = target.closest("button");
              if (button) {
                const label = `${button.getAttribute("aria-label") ?? ""} ${button.textContent ?? ""}`.toLowerCase();
                if (button.type === "submit" || /cart|buy now|add to|checkout/.test(label)) {
                  e.preventDefault();
                  e.stopPropagation();
                }
              }
            }}
            onSubmitCapture={(e) => e.preventDefault()}
          >
            <Nav dark={dark} onToggleDark={() => setDark((d) => !d)} />
            <main>
              <motion.div
                key={path}
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.42, ease: [0.22, 1, 0.36, 1] }}
              >
                <div className={ptWrapper ? "pt-16" : undefined}>
                  {visibleSections.length === 0 ? (
                    <div className="py-32 text-center text-sm text-muted-foreground">
                      This page has no sections. Add one from the library.
                    </div>
                  ) : (
                    <PageRenderer page={page} moduleData={moduleData} renderSection={renderSection} wrapSection={wrapSection} />
                  )}
                </div>
              </motion.div>
            </main>
            <Footer />
          </div>
        </PreviewCustomerProvider>
      </MemoryRouter>
    </MotionConfig>
  );
}

// ---------------------------------------------------------------------------
// Iframe host: true device viewport, scaled to fit, styles cloned.
// ---------------------------------------------------------------------------

function syncStyles(doc: Document) {
  const head = doc.head;
  head.querySelectorAll("[data-preview-style]").forEach((node) => node.remove());
  document.head
    .querySelectorAll('style, link[rel="stylesheet"], link[rel="preload"][as="font"]')
    .forEach((node) => {
      const clone = node.cloneNode(true) as HTMLElement;
      clone.setAttribute("data-preview-style", "");
      head.appendChild(clone);
    });
  doc.documentElement.lang = document.documentElement.lang || "en";
}

export default function PagePreview(props: PagePreviewProps) {
  const {
    slug,
    title,
    sections,
    moduleData,
    device,
    selectable = false,
    selectedUid,
    scrollRequest,
  } = props;
  const viewport = DEVICE_VIEWPORTS[device];
  const containerRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const rootRef = useRef<Root | null>(null);
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 });
  const [ready, setReady] = useState(false);

  const callbacksRef = useRef(props);
  callbacksRef.current = props;
  const onSelectSection = useCallback((uid: string) => callbacksRef.current.onSelectSection?.(uid), []);

  const srcDoc = useMemo(
    () =>
      `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
      `<base href="${window.location.origin}/">` +
      `<meta name="viewport" content="width=device-width, initial-scale=1">` +
      // Thin, quiet scrollbar: scrollable like a real browser, but it
      // does not fight the seamless editor canvas.
      `<style>html,body{margin:0;padding:0}body{min-height:100vh}#preview-root{min-height:100vh}` +
      `html{scrollbar-width:thin;scrollbar-color:rgba(122,110,88,.45) transparent}` +
      `::-webkit-scrollbar{width:8px;height:8px}` +
      `::-webkit-scrollbar-track{background:transparent}` +
      `::-webkit-scrollbar-thumb{background:rgba(122,110,88,.45);border-radius:4px}</style>` +
      `</head><body><div id="preview-root"></div></body></html>`,
    [],
  );

  // Measure the panel the preview must fill (the editor canvas panel
  // or the draft-preview modal body — both give this component a
  // definite height).
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const measure = () =>
      setContainerSize({ width: container.clientWidth, height: container.clientHeight });
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    measure();
    return () => observer.disconnect();
  }, []);

  // Fill-height sizing, previous-canvas presentation: desktop scales
  // to the panel's full inner width; tablet/mobile are centred at
  // their true width, never upscaled. In every case the iframe's
  // internal height is panelHeight / scale, so the scaled frame
  // exactly fills the panel height — no caption, no empty space
  // below, and vh matches the visible frame.
  const scale =
    containerSize.width > 0
      ? device === "desktop"
        ? containerSize.width / viewport.width
        : Math.min(1, containerSize.width / viewport.width)
      : 0.5;
  const frameHeight =
    containerSize.height > 0 ? Math.round(containerSize.height / scale) : viewport.height;

  const handleLoad = useCallback(() => {
    const iframe = iframeRef.current;
    const doc = iframe?.contentDocument;
    if (!iframe || !doc) return;
    syncStyles(doc);
    const mount = doc.getElementById("preview-root");
    if (mount && !rootRef.current) rootRef.current = createRoot(mount);
    setReady(true);
  }, []);

  // Keep cloned styles current (dev HMR rewrites <style> contents).
  useEffect(() => {
    if (!ready) return;
    let raf = 0;
    const observer = new MutationObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const doc = iframeRef.current?.contentDocument;
        if (doc) syncStyles(doc);
      });
    });
    observer.observe(document.head, { childList: true, subtree: true, characterData: true, attributes: true });
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [ready]);

  // Forward keydowns (undo/redo) from inside the frame to the editor.
  useEffect(() => {
    if (!ready) return;
    const view = iframeRef.current?.contentWindow;
    if (!view) return;
    const onKey = (event: KeyboardEvent) => callbacksRef.current.onPreviewKeyDown?.(event);
    view.addEventListener("keydown", onKey);
    return () => view.removeEventListener("keydown", onKey);
  }, [ready]);

  // Live render: same root every time, so scroll/Nav state survive.
  useEffect(() => {
    if (!ready || !rootRef.current) return;
    rootRef.current.render(
      <PreviewDocument
        slug={slug}
        title={title}
        sections={sections}
        moduleData={moduleData}
        selectable={selectable}
        selectedUid={selectedUid}
        onSelectSection={onSelectSection}
      />,
    );
  });

  // Unmount the iframe root with the host.
  useEffect(
    () => () => {
      const root = rootRef.current;
      rootRef.current = null;
      if (root) queueMicrotask(() => root.unmount());
    },
    [],
  );

  // Sections-list selection scrolls the frame to the section.
  useEffect(() => {
    if (!ready || !scrollRequest) return;
    const raf = requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const doc = iframeRef.current?.contentDocument;
        const el =
          doc?.querySelector(`[data-preview-section-uid="${scrollRequest.uid}"]`) ??
          doc?.querySelector(`[data-preview-section-uids~="${scrollRequest.uid}"]`);
        el?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    });
    return () => cancelAnimationFrame(raf);
  }, [ready, scrollRequest]);

  return (
    <div ref={containerRef} className="h-full w-full">
      <div
        className={cx(
          "relative mx-auto overflow-hidden bg-background",
          // Only the centred phone column gets a whisper of shadow so
          // it reads as a page on the beige panel; desktop/tablet sit
          // flush like the original canvas.
          device === "mobile" && "shadow-[0_2px_18px_rgba(28,26,22,0.18)]",
        )}
        style={{
          width: viewport.width * scale,
          height: containerSize.height > 0 ? containerSize.height : frameHeight * scale,
        }}
      >
        <iframe
          ref={iframeRef}
          title={`${viewport.label} preview of ${title}`}
          srcDoc={srcDoc}
          onLoad={handleLoad}
          width={viewport.width}
          height={frameHeight}
          className="block border-0 bg-background"
          style={{
            width: viewport.width,
            height: frameHeight,
            transform: `scale(${scale})`,
            transformOrigin: "top left",
          }}
        />
      </div>
    </div>
  );
}
