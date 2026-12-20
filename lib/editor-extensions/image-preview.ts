import {
  ViewPlugin,
  Decoration,
  type DecorationSet,
  type EditorView,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import { type Extension, RangeSetBuilder, type EditorState } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import { isRenderableImageUrl } from "./image-url.ts";

const IMAGE_REGEX = /!\[([^\]]*)\]\(([^)]+)\)/g;

function isInsideCode(state: EditorState, pos: number): boolean {
  const tree = syntaxTree(state);
  const node = tree.resolveInner(pos, 1);
  if (!node) return false;
  let n: typeof node | null = node;
  while (n) {
    if (n.name === "CodeBlock" || n.name === "InlineCode" || n.name === "FencedCode") {
      return true;
    }
    n = n.parent;
  }
  return false;
}

class ImageWidget extends WidgetType {
  url: string;
  alt: string;

  constructor(url: string, alt: string) {
    super();
    this.url = url;
    this.alt = alt;
  }

  toDOM() {
    const container = document.createElement("div");
    container.className = "cm-image-preview";

    const img = document.createElement("img");
    img.src = this.url;
    img.alt = this.alt;
    img.loading = "lazy";
    img.style.maxWidth = "100%";
    img.style.maxHeight = "200px";
    img.style.objectFit = "contain";
    img.style.borderRadius = "4px";
    img.style.border = "1px solid var(--border, #e5e7eb)";
    img.style.margin = "4px 0";
    img.onerror = () => {
      container.innerHTML =
        '<span style="color:var(--muted-foreground);font-size:12px">[broken image]</span>';
    };

    container.appendChild(img);
    return container;
  }

  eq(other: ImageWidget) {
    return this.url === other.url;
  }
}

/**
 * The preview decorations for a document: one inline widget per image that is
 * off the cursor line, not inside code, not an uploading- placeholder, and
 * whose address isRenderableImageUrl accepts. The widget must be inline, not a
 * block widget: @codemirror/view throws
 * "Block decorations may not be specified via plugins" for a block widget from
 * a view plugin, which stops the editor from rendering the document at all.
 *
 * Pure: it reads the state, the page address and the visible ranges it is
 * given, no DOM and no window, so the node test can run it directly. The
 * plugin passes the page address in.
 */
export function buildImagePreviewDecorations(
  state: EditorState,
  pageUrl: string,
  visibleRanges: readonly { from: number; to: number }[]
): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const cursorLine = state.doc.lineAt(state.selection.main.head).number;

  for (const { from, to } of visibleRanges) {
    const text = state.doc.sliceString(from, to);
    IMAGE_REGEX.lastIndex = 0;
    let match;
    while ((match = IMAGE_REGEX.exec(text)) !== null) {
      const start = from + match.index;
      const lineNum = state.doc.lineAt(start).number;

      if (lineNum === cursorLine) continue;
      if (isInsideCode(state, start)) continue;
      if (match[2].startsWith("uploading-")) continue;
      // Only render http(s) and page-relative addresses; data:, javascript: etc. are refused.
      if (!isRenderableImageUrl(match[2], pageUrl)) continue;

      builder.add(
        start,
        start,
        Decoration.widget({
          widget: new ImageWidget(match[2], match[1]),
          side: 1,
        })
      );
    }
  }
  return builder.finish();
}

const imagePreviewPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = buildImagePreviewDecorations(
        view.state,
        window.location.href,
        view.visibleRanges
      );
    }

    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged || update.selectionSet) {
        this.decorations = buildImagePreviewDecorations(
          update.view.state,
          window.location.href,
          update.view.visibleRanges
        );
      }
    }
  },
  { decorations: (v) => v.decorations }
);

export function imagePreviewExtension(): Extension {
  return imagePreviewPlugin;
}
