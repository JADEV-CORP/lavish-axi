/* global CSS, Element, Highlight, MutationObserver, NodeFilter, ResizeObserver, XMLSerializer, document, getComputedStyle, parent, window */

import { readArtifactRevisions } from "./artifact-revisions.js";
import { findTextMatches, findTextNodeIndex, isFindHotkeyEvent } from "./find-in-page.js";
import * as mermaidHelpers from "./mermaid-node.js";
import {
  appendNote,
  batchSummaryPrompt,
  copyAllText,
  fallbackAnswerPrompt,
  formatAnswerLines,
  hasOwnNoteField,
  isQueueAllOff,
  queueAllButtonLabel,
  queueAllStatusText,
  questionSubmitter,
  questionTitle,
  readQuestionFields,
  summarizeQuestions,
  topLevelQuestionScopes,
} from "./queue-all.js";
import { createPageApps, pageAppLimits } from "./page-apps.js";
import { tableCellTarget } from "./table-cell.js";
import { encodeToon } from "./toon-encode.js";

export const LAVISH_INTERNAL_QUEUE_KEY = "_lavishQueueKey";

export const MODE_TOGGLE_HOTKEY_KEY = "i";

export function isModeToggleHotkeyEvent(event) {
  if (event.shiftKey || event.altKey) return false;
  return Boolean(event.metaKey || event.ctrlKey) && String(event.key || "").toLowerCase() === MODE_TOGGLE_HOTKEY_KEY;
}

export const COMMAND_PALETTE_HOTKEY_KEY = "k";

export function isCommandPaletteHotkeyEvent(event) {
  if (event.shiftKey || event.altKey) return false;
  return (
    Boolean(event.metaKey || event.ctrlKey) && String(event.key || "").toLowerCase() === COMMAND_PALETTE_HOTKEY_KEY
  );
}

// Derive the browser-only replacement key used to collapse unsent updates for the same input.
// The key is stripped by the chrome before prompts are sent to the server or returned by poll.
export function deriveLavishQueueKey(element, options = {}) {
  function stringValue(value) {
    return value === null || value === undefined ? "" : String(value);
  }

  function attributeValue(el, name) {
    if (!el) return "";
    if (el.getAttribute) {
      const value = el.getAttribute(name);
      if (value !== null && value !== undefined) return value;
    }
    return el[name] || "";
  }

  function tagName(el) {
    return stringValue(el?.tagName || el?.nodeName).toLowerCase();
  }

  function closestElementMatching(el, selector) {
    return el && el.closest ? el.closest(selector) : null;
  }

  function elementPath(el) {
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && parts.length < 6) {
      let part = tagName(node) || "element";
      const id = stringValue(attributeValue(node, "id") || node.id).trim();
      if (id) {
        part += `#${id}`;
        parts.unshift(part);
        break;
      }

      const parent = node.parentElement;
      if (parent && parent.children) {
        const siblings = [...parent.children].filter((child) => tagName(child) === tagName(node));
        if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      node = parent;
    }
    return parts.join(" > ");
  }

  function scopeKey(el) {
    const scope = closestElementMatching(el, "form,fieldset") || el?.parentElement || el;
    const tag = tagName(scope) || "scope";
    const explicit = stringValue(
      attributeValue(scope, "data-lavish-question") || attributeValue(scope, "id") || attributeValue(scope, "name"),
    ).trim();
    if (explicit) return `${tag}:${explicit}`;
    return elementPath(scope) || tag;
  }

  function controlIdentity(el) {
    const identity = stringValue(attributeValue(el, "name") || attributeValue(el, "id") || el?.name).trim();
    if (identity) return identity;
    return elementPath(el);
  }

  function isKeyedInputType(type) {
    return !new Set(["button", "submit", "reset", "file", "image", "hidden", "radio", "checkbox"]).has(type);
  }

  if (Object.hasOwn(options, "queueKey")) {
    return stringValue(options.queueKey).trim();
  }

  const question = closestElementMatching(element, "[data-lavish-question]");
  const questionKey = stringValue(attributeValue(question, "data-lavish-question")).trim();
  if (questionKey) return `question:${questionKey}`;

  const tag = tagName(element);
  const type = stringValue(attributeValue(element, "type") || element?.type).toLowerCase();
  const scope = scopeKey(element);

  if (tag === "input" && type === "radio") {
    const name = stringValue(attributeValue(element, "name") || element?.name).trim();
    if (name) return `radio:${scope}:${name}`;
    return "";
  }

  if (tag === "input" && type === "checkbox") {
    const identity = controlIdentity(element);
    const explicitValue = stringValue(element?.getAttribute ? element.getAttribute("value") : "").trim();
    const option = explicitValue || stringValue(attributeValue(element, "id") || elementPath(element)).trim();
    if (identity) return `checkbox:${scope}:${identity}:${option}`;
    return "";
  }

  if (tag === "select" || tag === "textarea" || (tag === "input" && isKeyedInputType(type))) {
    const identity = controlIdentity(element);
    if (identity) return `field:${scope}:${identity}`;
  }

  return "";
}

export function isNativeInteractiveControl(el) {
  if (!el || !el.closest) return false;
  if (
    el.closest(
      "button,input,select,textarea,option,optgroup,label,summary,[contenteditable]:not([contenteditable='false'])",
    )
  ) {
    return true;
  }
  const widget = el.closest(
    "[role='button'],[role='checkbox'],[role='combobox'],[role='menuitem'],[role='menuitemcheckbox']," +
      "[role='menuitemradio'],[role='option'],[role='radio'],[role='switch'],[role='tab'],[role='treeitem']",
  );
  if (!widget) return false;
  const link = el.closest("a[href]");
  return !(link && widget.contains(link));
}

// A severe text failure needs rendered-fragment proof. Scroll dimensions include harmless font
// ink, masks, transforms, and offscreen carousel content, so they are never sufficient. A line is
// severe only when a material portion of a real text fragment crosses its own clipping boundary,
// or a wrapped line spills substantially outside its own visible box. Explicit truncation and
// standard accessibility hiding are author intent and stay silent.
export function classifySevereTextOverflow({
  fragments,
  box,
  overflowX,
  overflowY,
  isTruncated = false,
  isVisuallyHidden = false,
  minOutsideRatio = 0.2,
  epsilon = 1,
}) {
  function overflowOf(fragment, boundary, axis) {
    const start = Number(axis === "horizontal" ? fragment.left : fragment.top);
    const end = Number(axis === "horizontal" ? fragment.right : fragment.bottom);
    const boxStart = Number(axis === "horizontal" ? boundary.left : boundary.top);
    const boxEnd = Number(axis === "horizontal" ? boundary.right : boundary.bottom);
    const explicitSize = Number(axis === "horizontal" ? fragment.width : fragment.height);
    const size = Number.isFinite(explicitSize) ? Math.max(0, explicitSize) : Math.max(0, end - start);
    if (![start, end, boxStart, boxEnd, size].every(Number.isFinite) || size <= 0) {
      return { overflowPx: 0, outsideRatio: 0, centerOutside: false };
    }
    const before = Math.max(0, boxStart - start);
    const after = Math.max(0, end - boxEnd);
    const center = start + size / 2;
    return {
      overflowPx: Math.max(before, after),
      outsideRatio: Math.min(1, (before + after) / size),
      centerOutside: center < boxStart || center > boxEnd,
    };
  }

  if (isTruncated || isVisuallyHidden || !box || !Array.isArray(fragments) || fragments.length === 0) return null;

  const clipsX = overflowX === "hidden" || overflowX === "clip";
  const clipsY = overflowY === "hidden" || overflowY === "clip";
  const spillsY = overflowY === "visible";
  const scrollsX = overflowX === "auto" || overflowX === "scroll";
  const scrollsY = overflowY === "auto" || overflowY === "scroll";
  let strongest = null;

  for (const fragment of fragments) {
    const horizontal = overflowOf(fragment, box, "horizontal");
    const vertical = overflowOf(fragment, box, "vertical");
    const severeX =
      clipsX &&
      !scrollsX &&
      horizontal.overflowPx > epsilon &&
      (horizontal.centerOutside || horizontal.outsideRatio >= minOutsideRatio);
    const severeY = (clipsY || spillsY) && !scrollsY && vertical.overflowPx > epsilon && vertical.centerOutside;
    const candidates = [
      severeX ? { axis: "horizontal", kind: "clipped-text", overflowPx: horizontal.overflowPx } : null,
      severeY ? { axis: "vertical", kind: "clipped-text", overflowPx: vertical.overflowPx } : null,
    ];
    for (const candidate of candidates) {
      if (candidate && (!strongest || candidate.overflowPx > strongest.overflowPx)) strongest = candidate;
    }
  }

  return strongest;
}

export function classifyMaterialRectEscape({
  rect,
  boundary,
  axes = ["horizontal", "vertical"],
  minOutsidePx = 4,
  minOutsideRatio = 0.2,
}) {
  let strongest = null;
  for (const axis of axes) {
    const start = Number(axis === "horizontal" ? rect?.left : rect?.top);
    const end = Number(axis === "horizontal" ? rect?.right : rect?.bottom);
    const boundaryStart = Number(axis === "horizontal" ? boundary?.left : boundary?.top);
    const boundaryEnd = Number(axis === "horizontal" ? boundary?.right : boundary?.bottom);
    const explicitSize = Number(axis === "horizontal" ? rect?.width : rect?.height);
    const size = Number.isFinite(explicitSize) ? Math.max(0, explicitSize) : Math.max(0, end - start);
    if (![start, end, boundaryStart, boundaryEnd, size].every(Number.isFinite) || size <= 0) continue;
    const before = Math.max(0, boundaryStart - start);
    const after = Math.max(0, end - boundaryEnd);
    const outsidePx = Math.max(before, after);
    const outsideRatio = Math.min(1, (before + after) / size);
    const center = start + size / 2;
    const centerOutside = center < boundaryStart || center > boundaryEnd;
    if (outsidePx < minOutsidePx || (!centerOutside && outsideRatio < minOutsideRatio)) continue;
    const candidate = {
      axis,
      side: before >= after ? "start" : "end",
      overflowPx: outsidePx,
    };
    if (!strongest || candidate.overflowPx > strongest.overflowPx) strongest = candidate;
  }
  return strongest;
}

// Tiny document deltas are cosmetic. A page failure becomes reportable only when meaningful
// content materially escapes the usable viewport; callers establish that content evidence from
// actual visible element bounds.
export function isMaterialPageOverflow({ overflowPx, viewportWidth, hasEscapedContent }) {
  const overflow = Number(overflowPx);
  const width = Number(viewportWidth);
  const materialThreshold = Math.max(24, Number.isFinite(width) ? width * 0.05 : 24);
  return Boolean(hasEscapedContent) && Number.isFinite(overflow) && overflow >= materialThreshold;
}

export function findStableLayoutFindings(first, second) {
  const key = (finding) => `${finding.kind}:${finding.selector}:${finding.axis || ""}`;
  const firstKeys = new Set(
    (Array.isArray(first) ? first : []).filter((finding) => finding?.severity === "error").map(key),
  );
  return (Array.isArray(second) ? second : []).filter(
    (finding) => finding?.severity === "error" && firstKeys.has(key(finding)),
  );
}

export function isNearTotalOcclusion({ occludedSamples, totalSamples, minSamples = 5, minRatio = 0.9 }) {
  const occluded = Number(occludedSamples);
  const total = Number(totalSamples);
  return Number.isFinite(occluded) && Number.isFinite(total) && total >= minSamples && occluded / total >= minRatio;
}

/**
 * Whether a picked/dropped/pasted file is within the client-side byte limit, and
 * the message to show if not. Returns "" when the file is acceptable.
 *
 * @param {number} size the file's byte length (`File.size`)
 * @param {number} maxBytes the limit; <= 0 or non-finite means "no client limit"
 * @returns {string} "" if acceptable, else a human-readable error
 */
export function attachmentSizeError(size, maxBytes) {
  const cap = Number(maxBytes);
  if (!Number.isFinite(cap) || cap <= 0) return "";
  const n = Number(size);
  if (!Number.isFinite(n) || n <= cap) return "";
  // Inlined formatter: a serialized SDK helper may reference only its own args and
  // browser globals, never a non-exported sibling.
  const limit = cap >= 1024 * 1024 ? Math.round(cap / (1024 * 1024)) + " MB" : Math.round(cap / 1024) + " KB";
  return "Image is larger than the " + limit + " limit";
}

/**
 * Decide the fate of a whole batch of picked/dropped files in ONE pass, so the card
 * can apply them and render once instead of re-rendering the entire chip DOM per file
 * (O(N²) on a large multi-drop, D7). Each decision is `skip` (wrong mime), `error`
 * (over the size limit, with the message), `cap` (would exceed the per-prompt count),
 * or `accept` (carry the file forward to upload). The count cap is honored ACROSS the
 * batch, not reset per file.
 *
 * @param {ArrayLike<any>} files
 * @param {{ currentCount?: number, maxCount?: number, maxBytes?: number, accepted?: Record<string, boolean> }} options
 * @returns {Array<{ kind: string, file?: any, error?: string }>}
 */
export function classifyAttachmentBatch(files, options = {}) {
  const { currentCount = 0, maxCount = Infinity, maxBytes = 0, accepted = {} } = options;
  const decisions = [];
  let count = currentCount;
  for (const file of Array.from(files || [])) {
    if (!file || !accepted[file.type]) {
      decisions.push({ kind: "skip" });
      continue;
    }
    const error = attachmentSizeError(file.size, maxBytes);
    if (error) {
      decisions.push({ kind: "error", error });
      continue;
    }
    if (count >= maxCount) {
      decisions.push({ kind: "cap" });
      continue;
    }
    count += 1;
    decisions.push({ kind: "accept", file });
  }
  return decisions;
}

/**
 * Split a drop/paste into the images the card can attach and the names of the
 * files it cannot.
 *
 * Both halves are always reported. A mixed drop (a screenshot alongside a PDF)
 * used to accept the images and say nothing about the rest, because the
 * unsupported branch only ran when NO image was found - so the companion files
 * vanished with no feedback. The card attaches what it can and raises a visible
 * error chip for each file it cannot, rather than silently dropping either half.
 *
 * @param {{ files?: ArrayLike<any>, items?: ArrayLike<any> }|null|undefined} dataTransfer
 * @param {Record<string, boolean>} acceptedMime
 * @returns {{ images: any[], unsupported: string[] }}
 */
export function partitionDroppedFiles(dataTransfer, acceptedMime) {
  const accepted = acceptedMime || {};
  const images = [];
  const unsupported = [];
  if (!dataTransfer) return { images, unsupported };
  const files = Array.from(dataTransfer.files || []).filter(Boolean);
  for (const file of files) {
    if (accepted[file.type]) images.push(file);
    else unsupported.push(file.name || "file");
  }
  if (!files.length) {
    // Pasted screenshots arrive as items, not files, in some browsers.
    for (const item of Array.from(dataTransfer.items || [])) {
      if (!item || item.kind !== "file") continue;
      if (accepted[item.type]) {
        const file = item.getAsFile();
        if (file) images.push(file);
      } else {
        unsupported.push("file");
      }
    }
  }
  return { images, unsupported };
}

/**
 * Build the accepted-image lookups the annotation card needs from the server's
 * `ACCEPTED_IMAGE_MIME` list, threaded in by `createSdkJs`.
 *
 * The card's paste/drop filter and its file picker's `accept` attribute both come
 * from the returned value, so no surface can offer a format another one refuses.
 * The literal is only the unwired fallback (a direct `createArtifactSdk` call in a
 * unit test), matching how the count and byte caps behave.
 *
 * @param {string[]|null|undefined} list
 * @returns {{ mimes: string[], accepted: Record<string, boolean>, accept: string }}
 */
export function acceptedImageTypes(list) {
  const named = (Array.isArray(list) ? list : []).map(String).filter(Boolean);
  const mimes = named.length ? named : ["image/png", "image/jpeg", "image/webp"];
  /** @type {Record<string, boolean>} */
  const accepted = {};
  for (const mime of mimes) accepted[mime] = true;
  return { mimes, accepted, accept: mimes.join(",") };
}

/**
 * Split a paste over the annotation textarea into the images it can attach and
 * whether the browser's own text paste must be preserved.
 *
 * A screenshot pasted alone should not also drop its (usually empty or
 * placeholder) text into the textarea, so that paste is consumed. A paste that
 * carries real text alongside an image is a mixed paste: the image attaches AND
 * the text must still land, so the default is left intact.
 *
 * Placeholder text includes the pasted files' own names: Finder/Explorer file
 * copies put the file's name or full path in text/plain, and keeping it would
 * silently paste a filesystem path beside the attached image. Text is kept
 * only when at least one line is not a pasted image's name or path.
 *
 * @param {{ files?: ArrayLike<any>, items?: ArrayLike<any>, getData?: (type: string) => string }|null|undefined} clipboardData
 * @param {Record<string, boolean>} acceptedMime
 * @returns {{ images: any[], keepTextPaste: boolean }}
 */
export function planClipboardPaste(clipboardData, acceptedMime) {
  const { images } = partitionDroppedFiles(clipboardData, acceptedMime);
  const text = clipboardData && clipboardData.getData ? clipboardData.getData("text/plain") : "";
  const lines = String(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const names = images.map((file) => String((file && file.name) || "")).filter(Boolean);
  const keepTextPaste =
    lines.length > 0 &&
    !(
      names.length > 0 &&
      lines.every((line) =>
        names.some((name) => line === name || line.endsWith("/" + name) || line.endsWith("\\" + name)),
      )
    );
  return { images, keepTextPaste };
}

/**
 * Decide whether an incoming `lavish:attachmentResult` may be applied to this
 * document's chips. Two independent conditions, both required:
 *
 * 1. It came from the chrome (`event.source === parent`). The SDK's listener is on
 *    `window`, so without this the artifact can post to ITSELF and hand its own
 *    chips any server id - the upload mediation the chrome performs is bypassed.
 * 2. It carries THIS document's upload nonce. Chip ids (`att-1`, `att-2`, ...)
 *    restart on every document load, so a result still in flight across an iframe
 *    reload would otherwise match a brand-new chip by id alone and mark it ready
 *    with the previous document's image. The nonce is minted per document, so a
 *    pre-reload result can never match.
 *
 * The nonce is compared by exact string identity - no coercion, no truthiness -
 * so a hostile `{nonce: true}` or `{nonce: [realNonce]}` cannot pass.
 *
 * @param {{ source?: unknown, data?: { nonce?: unknown } }} event the message event
 * @param {{ parentWindow?: unknown, nonce?: string }} context this document's upload identity
 * @returns {boolean}
 */
export function isTrustedAttachmentResult(event, context = {}) {
  if (!event || !context.parentWindow || event.source !== context.parentWindow) return false;
  const expected = context.nonce;
  if (typeof expected !== "string" || !expected) return false;
  const actual = (event.data || {}).nonce;
  return typeof actual === "string" && actual === expected;
}

/**
 * @param {{ itemCount?: number, maxCount?: number, capRejected?: boolean, queueBlocked?: boolean, hasPending?: boolean, hasErrors?: boolean }} [state]
 * @returns {string}
 */
export function deriveAttachmentNoticeState(state = {}) {
  const itemCount = Number(state.itemCount) || 0;
  const maxCount = Number(state.maxCount) || 0;
  if (state.queueBlocked && state.hasPending) return "Waiting for an image to finish uploading…";
  if (state.queueBlocked && state.hasErrors) return "An image couldn't be attached. Retry or remove it before queuing.";
  if (state.capRejected && maxCount > 0 && itemCount >= maxCount)
    return "You can attach up to " + maxCount + " image" + (maxCount === 1 ? "" : "s") + ".";
  return "";
}

/**
 * @param {*} deriveQueueKey
 * @param {*} [isNativeInteractive]
 * @param {*} [mermaid]
 * @param {number} [artifactRevision]
 * @param {string} [artifactLoadToken]
 * @param {string} [sessionKey]
 * @param {{ maxAttachmentCount?: number, maxAttachmentBytes?: number, acceptedImageMime?: string[], pageAppLimits?: Record<string, number> }} [options]
 */
export function createArtifactSdk(
  deriveQueueKey,
  isNativeInteractive = isNativeInteractiveControl,
  mermaid = mermaidHelpers,
  artifactRevision = 0,
  artifactLoadToken = "",
  sessionKey = "",
  options = {},
) {
  const { isMermaidSvg, mermaidNodeFrom, mermaidNodeElement } = mermaid;
  function postArtifactMessage(type, payload = {}) {
    parent.postMessage({ type, ...payload, artifact_load_token: String(artifactLoadToken || "") }, "*");
  }
  // Only an explicit "off" declaration on the root opts out; absent or unknown
  // values keep the artifact annotatable by default.
  const initialAnnotationMode = document.documentElement.getAttribute("data-lavish-annotate") !== "off";
  let annotationMode = initialAnnotationMode;
  let hovered = null;
  let selected = null;
  let ignoreNextClick = false;
  // Selectors the chrome reports as carrying a queued note. A click on one opens that note in the
  // chrome's panel instead of a fresh card; the note's words never enter this document.
  let queuedAnchorSelectors = new Set();
  // Marks Lavish draws over the artifact: a numbered pin per queued note (the chrome sends the
  // numbers) and an outline per block of the revision round the reviewer chose. They live in the
  // shadow root and follow their elements on scroll and resize; the artifact's DOM is never touched.
  let notePins = [];
  let hotPinSelector = "";
  let queuedAckSequence = 0;
  const pendingQueuedAcks = new Map();
  // Every prompt the page queues, so Queue all can tell whether a question's own control queued.
  let queuedPromptCount = 0;
  let queueAllAckAnchor = null;
  let outlinedRevision = "";
  let overlayFrame = 0;
  // The element each note was queued from, by its selector. A selector is unique only for the
  // page it was made on, so while that element is still in the page, identity decides the match.
  const queuedAnchorElements = new Map();
  let shadow = null;
  let counter = 0;
  const ids = new WeakMap();

  // Image attachments for the open annotation card. These are UX guides only - the
  // server re-validates size and enforces the per-prompt count/byte caps at queue
  // time (see attachment-store.js), rejecting the entire send batch on a mismatch
  // so the chrome can preserve the queue and surface the correction to the user.
  // The count cap mirrors the server's LAVISH_AXI_MAX_ATTACHMENTS_PER_PROMPT, passed
  // in via createSdkJs (W1); the literal 4 is only the fallback when the SDK runs
  // without that wiring (e.g. a unit-test call to createArtifactSdk).
  const ATTACHMENT_MAX_COUNT =
    Number.isFinite(options.maxAttachmentCount) && options.maxAttachmentCount > 0 ? options.maxAttachmentCount : 4;
  // The per-image byte limit, threaded from the server via createSdkJs. 0 means "no
  // client-side gate" (the server still enforces its own cap); it is the fallback
  // when the SDK runs unwired, e.g. a direct createArtifactSdk unit call. Checking
  // it in add() BEFORE reading the file is what stops a multi-GB drop from being
  // allocated and structured-cloned into the chrome ahead of any rejection.
  const ATTACHMENT_MAX_BYTES =
    Number.isFinite(options.maxAttachmentBytes) && options.maxAttachmentBytes > 0 ? options.maxAttachmentBytes : 0;
  const ATTACHMENT_IMAGE_TYPES = acceptedImageTypes(options.acceptedImageMime);
  const ATTACHMENT_ACCEPTED_MIME = ATTACHMENT_IMAGE_TYPES.accepted;
  // Minted once per document load and stamped on every upload, so a result the
  // chrome posts back can be tied to the exact document that asked for it. Chip
  // ids restart at att-1 on each load, so they cannot do this on their own: an
  // upload still in flight across a live-reload would otherwise land on a new
  // document's first chip. `randomUUID` needs a secure context, which the
  // sandboxed artifact frame is not guaranteed to be, hence the fallback - this
  // value only has to be unique per document, never unguessable.
  const ATTACHMENT_NONCE =
    typeof crypto !== "undefined" && crypto.randomUUID
      ? crypto.randomUUID()
      : "n" + Math.random().toString(36).slice(2) + Date.now().toString(36);
  let attachmentLocalCounter = 0;
  // Page apps (src/page-apps.js): storage, ask the agent, files in and out, over one request
  // channel to the chrome. Results are bound to this document by their own nonce, like uploads.
  const pageApps = createPageApps({
    post: postArtifactMessage,
    nonce:
      typeof crypto !== "undefined" && crypto.randomUUID
        ? crypto.randomUUID()
        : "p" + Math.random().toString(36).slice(2) + Date.now().toString(36),
    limits: pageAppLimits(options.pageAppLimits),
    encodeToon,
  });
  // The controller for the currently open card, so upload results routed from the
  // chrome reach the right chips. Only one card is ever open at a time.
  let activeAttachments = null;

  // A clean, self-contained close glyph: the SVG path is inlined directly (no
  // <use>/sprite/symbol/CSS-mask reference), so it paints inside the sandboxed
  // annotation-card iframe where any external symbol reference would resolve to
  // nothing. The X sits inside a 14-unit viewBox with even margins so it is
  // optically centered in the round button.
  const REMOVE_ICON =
    '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M3.5 3.5l7 7M10.5 3.5l-7 7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';

  function attachmentChipHtml(item, index) {
    const name = escapeAnnotationText(item.name || "image");
    const thumb = item.url
      ? '<img class="lavish-attachment-thumb" src="' + escapeAnnotationText(item.url) + '" alt="">'
      : '<span class="lavish-attachment-thumb lavish-attachment-thumb-empty" aria-hidden="true"></span>';
    let status = "";
    if (item.status === "uploading") status = '<span class="lavish-attachment-status">Uploading…</span>';
    else if (item.status === "error")
      status =
        '<span class="lavish-attachment-status lavish-attachment-status-error">' +
        escapeAnnotationText(item.error || "Upload failed") +
        "</span>";
    // Only a real (retryable) upload gets a Retry button; a rejected non-image has no file.
    const retry =
      item.status === "error" && item.file
        ? '<button type="button" class="lavish-attachment-retry" data-attachment-retry="' + index + '">Retry</button>'
        : "";
    return (
      '<div class="lavish-attachment-chip' +
      (item.status === "error" ? " is-error" : "") +
      '">' +
      thumb +
      '<span class="lavish-attachment-body"><span class="lavish-attachment-name" title="' +
      name +
      '">' +
      name +
      "</span>" +
      status +
      "</span>" +
      retry +
      '<button type="button" class="lavish-attachment-remove" data-attachment-remove="' +
      index +
      '" aria-label="Remove image" title="Remove">' +
      REMOVE_ICON +
      "</button></div>"
    );
  }

  // Per-card image attachment state. Captures files, renders chips, drives uploads
  // through the chrome (which owns the same-origin server round trip), and reports
  // which uploads are ready to ride along with the queued prompt.
  /**
   * @param {HTMLElement} listEl
   * @param {{ notify?: (message: string) => void, onLayout?: () => void }} [config]
   */
  function makeAttachmentsController(listEl, { notify = () => {}, onLayout = () => {} } = {}) {
    const items = [];
    let capRejected = false;
    let queueBlocked = false;

    function render() {
      if (items.length < ATTACHMENT_MAX_COUNT) capRejected = false;
      if (!hasPending() && !hasErrors()) queueBlocked = false;
      notify(
        deriveAttachmentNoticeState({
          itemCount: items.length,
          maxCount: ATTACHMENT_MAX_COUNT,
          capRejected,
          queueBlocked,
          hasPending: hasPending(),
          hasErrors: hasErrors(),
        }),
      );
      listEl.innerHTML = items.map((item, index) => attachmentChipHtml(item, index)).join("");
      listEl.hidden = items.length === 0;
      for (const button of listEl.querySelectorAll("[data-attachment-remove]")) {
        button.addEventListener("click", () => removeAt(Number(button.getAttribute("data-attachment-remove"))));
      }
      for (const button of listEl.querySelectorAll("[data-attachment-retry]")) {
        button.addEventListener("click", () => retryAt(Number(button.getAttribute("data-attachment-retry"))));
      }
      // Chip rows change the card's height, so let the card re-clamp itself back
      // inside the viewport (W3) - otherwise a grown card can push Queue/Cancel off
      // the bottom of the frame.
      onLayout();
    }

    function upload(item) {
      item.status = "uploading";
      item.error = "";
      render();
      item.file
        .arrayBuffer()
        .then((bytes) => {
          if (!items.includes(item)) return;
          // Route through postArtifactMessage so the message carries the current
          // artifact_load_token - the chrome drops any artifact message without it
          // before the upload handler ever runs.
          postArtifactMessage("lavish:uploadAttachment", {
            nonce: ATTACHMENT_NONCE,
            localId: item.localId,
            name: item.name,
            mime: item.mime,
            bytes,
          });
        })
        .catch(() => {
          if (!items.includes(item)) return;
          item.status = "error";
          item.error = "Could not read image";
          render();
        });
    }

    // Append the chips for a whole batch, then render ONCE and start the uploads. The
    // per-file decision (mime / size / count cap) is made by classifyAttachmentBatch;
    // this only materializes chips + object URLs. A size error becomes a dismissible
    // chip (the oversized file is never read - see round-7 (a)); a cap rejection sets
    // the notice; accepted files upload. Uploads are count-capped (<= ATTACHMENT_MAX_COUNT),
    // so the render-per-upload they trigger is bounded, not O(N).
    function addFiles(fileList) {
      const files = [...(fileList || [])];
      const decisions = classifyAttachmentBatch(files, {
        currentCount: items.length,
        maxCount: ATTACHMENT_MAX_COUNT,
        maxBytes: ATTACHMENT_MAX_BYTES,
        accepted: ATTACHMENT_ACCEPTED_MIME,
      });
      const toUpload = [];
      let added = false;
      for (const decision of decisions) {
        if (decision.kind === "cap") {
          capRejected = true;
        } else if (decision.kind === "error") {
          items.push({
            localId: "att-" + ++attachmentLocalCounter,
            file: null,
            name: decision.file?.name || "image",
            mime: "",
            status: "error",
            id: "",
            error: decision.error,
            url: "",
          });
        } else if (decision.kind === "accept") {
          const item = {
            localId: "att-" + ++attachmentLocalCounter,
            file: decision.file,
            name: decision.file.name || "image",
            mime: decision.file.type,
            status: "uploading",
            id: "",
            error: "",
            url: URL.createObjectURL(decision.file),
          };
          items.push(item);
          toUpload.push(item);
          added = true;
        }
      }
      render();
      for (const item of toUpload) upload(item);
      return added;
    }

    function removeAt(index) {
      const item = items[index];
      if (!item) return;
      if (item.url) URL.revokeObjectURL(item.url);
      items.splice(index, 1);
      render();
    }

    function retryAt(index) {
      if (items[index] && items[index].file) upload(items[index]);
    }

    // Surface dropped non-images as dismissible UNSUPPORTED_TYPE error chips (no file,
    // so no thumbnail and no retry) instead of letting the browser open them. Batched:
    // a mixed drop of many unsupported files pushes all chips, then renders ONCE, so N
    // rejections cost one DOM rebuild rather than N (D7).
    function rejectUnsupportedBatch(names) {
      for (const name of names || []) {
        items.push({
          localId: "att-" + ++attachmentLocalCounter,
          file: null,
          name: name || "file",
          mime: "",
          status: "error",
          id: "",
          error: "UNSUPPORTED_TYPE",
          url: "",
        });
      }
      render();
    }

    function rejectUnsupported(name) {
      rejectUnsupportedBatch([name]);
    }

    function handleResult(localId, ok, id, error) {
      const item = items.find((entry) => entry.localId === localId);
      if (item) {
        if (ok && id) {
          item.status = "ready";
          item.id = String(id);
          item.error = "";
        } else {
          item.status = "error";
          item.error = String(error || "Upload failed");
        }
        render();
      }
    }

    function collectReady() {
      return items
        .filter((item) => item.status === "ready" && item.id)
        .map((item) => ({ id: item.id, name: item.name }));
    }

    function hasReady() {
      return items.some((item) => item.status === "ready" && item.id);
    }

    // Any chip still mid-flight. Queuing while one is uploading would silently drop
    // it (collectReady excludes it, and closeCard destroys the controller), so the
    // send path gates on this (R2.4).
    function hasPending() {
      return items.some((item) => item.status === "uploading");
    }

    // Any chip in the error state - a failed upload (retryable) or a rejected
    // non-image. collectReady drops these and closeCard destroys the card, so queuing
    // while one is present would silently discard the failed attachment along with its
    // retry/remove UI; the send path gates on this and keeps the card open (W2).
    function hasErrors() {
      return items.some((item) => item.status === "error");
    }

    function setQueueBlocked(value) {
      queueBlocked = Boolean(value);
      render();
    }

    function destroy() {
      for (const item of items) if (item.url) URL.revokeObjectURL(item.url);
      items.length = 0;
    }

    render();
    return {
      addFiles,
      rejectUnsupported,
      rejectUnsupportedBatch,
      handleResult,
      collectReady,
      hasReady,
      hasPending,
      hasErrors,
      setQueueBlocked,
      destroy,
    };
  }

  function uid(el) {
    if (!ids.has(el)) ids.set(el, String(++counter));
    return ids.get(el);
  }

  function escapeAnnotationText(value) {
    return String(value).replace(
      /[&<>"']/g,
      (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char],
    );
  }

  function selector(el) {
    if (!el || !el.tagName) return "";

    // Five levels is the short common case; past it, keep climbing until the chain names only
    // this element, or an id or the root stops it. Two structurally identical elements would
    // otherwise share a selector, and a click on one would reopen the other's queued note.
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && (parts.length < 5 || !selectsOnly(parts))) {
      let part = node.localName || node.tagName.toLowerCase();
      if (node.id) {
        const idPart = part + "#" + CSS.escape(node.id);
        // Generated pages repeat ids; only an id that names this one element ends the climb.
        if (selectsOnly([idPart, ...parts])) {
          parts.unshift(idPart);
          break;
        }
        part = idPart;
      }

      const parent = node.parentElement;
      if (parent) {
        const same = [...parent.children].filter((x) => x.tagName === node.tagName);
        if (same.length > 1) part += ":nth-of-type(" + (same.indexOf(node) + 1) + ")";
      }
      parts.unshift(part);
      node = parent;
    }

    return parts.join(" > ");
  }

  function rememberQueuedAnchor(note, el) {
    if (note.target?.type === "text-range") return;
    if (note.selector && el && typeof WeakRef === "function") queuedAnchorElements.set(note.selector, new WeakRef(el));
  }

  // Which queued note a click reopens, given the clicked element's `context()`. The clicked
  // element's own note wins; a click inside a diagram node then finds the node's note, because
  // the node is one target however deep the click lands. A table cell's note stays on the exact
  // element clicked.
  function queuedAnchorFor(el, clicked) {
    const own = queuedAnchorOf(el, clicked.selector);
    if (own || clicked.target?.type !== "mermaid-node") return own;
    const node = mermaidNodeElement(el);
    return node ? queuedAnchorOf(node, clicked.target.selector) : "";
  }

  // The queued note that belongs to `el`, whose selector in this page is `freshSelector`. A note
  // queued in this page matches only the element it was queued from, and stops matching anything
  // once that element leaves the page: whatever now matches its selector is a different element.
  // A note this page never saw queued (the frame reloaded) falls back to its selector: the same
  // string, or a selector whose only match in the page is `el`. The chrome lists each selector at
  // its newest note and opens the newest note carrying it, so the list is walked newest first: an
  // element whose selector changed between two notes reopens the newer one.
  function queuedAnchorOf(el, freshSelector) {
    for (const candidate of [...queuedAnchorSelectors].reverse()) {
      const ref = queuedAnchorElements.get(candidate);
      if (ref) {
        // A removed element is never the one clicked, so its note matches nothing until a reload.
        if (ref.deref() === el) return candidate;
        continue;
      }
      if (candidate === freshSelector) return candidate;
      try {
        const matches = document.querySelectorAll(candidate);
        if (matches.length === 1 && matches[0] === el) return candidate;
      } catch {
        // A stored selector the browser cannot parse simply matches nothing.
      }
    }
    return "";
  }

  function selectsOnly(parts) {
    try {
      return document.querySelectorAll(parts.join(" > ")).length === 1;
    } catch {
      return true;
    }
  }

  // Cut by UTF-16 code units, but never leave half of a surrogate pair at the end: a lone
  // surrogate (half an emoji) makes the persisted session store invalid for strict JSON readers.
  function clipText(text, max) {
    const clipped = text.slice(0, max);
    const last = clipped.charCodeAt(clipped.length - 1);
    return last >= 0xd800 && last <= 0xdbff ? clipped.slice(0, -1) : clipped;
  }

  // `table` is opt-in because resolving a cell's row and column walks the whole table, while
  // `snapshot()` calls this for every element in the document and reads only uid/tag/text.
  // `selector` is opt-out because generating one can query the whole document to prove it is
  // unique, and `snapshot()` reads only uid/tag/text for every element.
  function context(el, { table = false, withSelector = true } = {}) {
    const base = {
      uid: uid(el),
      selector: withSelector ? selector(el) : "",
      tag: (el.tagName || "").toLowerCase(),
      text: clipText((el.innerText || el.textContent || "").trim().replace(/\s+/g, " "), 240),
    };

    // Semantic table coordinates are extra context, never a replacement identity: the highlight
    // outlines the element the reviewer clicked, so its selector, tag, and text must keep
    // describing that exact element rather than being coarsened up to the enclosing cell.
    const tableTarget = table ? tableCellTarget(el, selector) : null;
    if (tableTarget) base.target = tableTarget;

    const mermaidNode = mermaidNodeFrom(el, withSelector ? selector : null);
    if (mermaidNode) {
      base.tag = "mermaid-node";
      base.text = mermaidNode.label || base.text;
      base.target = mermaidNode;
    }

    return base;
  }

  // Hover and click must outline the exact element they annotate. Clicking inside
  // a Mermaid diagram annotates the whole <g> node, so resolve a raw event target
  // up to that node before highlighting; every other element annotates itself.
  function annotationTargetEl(el) {
    return mermaidNodeElement(el) || el;
  }

  // ---------------------------------------------------------------------------
  // Mermaid diagram enhancement: pan/zoom in explore mode, freeze in annotate
  // mode. All of this operates on the rendered SVG only; the saved artifact is
  // never modified, so a diagram still renders identically when opened directly.
  // Node identity/label extraction lives in the injected `mermaid` helpers so it
  // can be unit tested and shared with the server-side target validator.
  // ---------------------------------------------------------------------------

  const mermaidViewports = new WeakMap();

  function findMermaidSvgs() {
    const svgs = new Set();
    for (const svg of document.querySelectorAll("svg")) {
      if (isMermaidSvg(svg)) svgs.add(svg);
    }
    return [...svgs];
  }

  // A minimal, dependency-free viewBox-based pan/zoom. Kept small on purpose:
  // "nodes only" annotation plus freeze-on-annotate means we do not need
  // momentum, gestures, or a full pan/zoom library here. svg-pan-zoom is a
  // documented drop-in upgrade if richer interaction is wanted later.
  function createViewport(svg) {
    const bbox = svg.getBBox ? safeBBox(svg) : null;
    const initial = readViewBox(svg) || (bbox ? { x: bbox.x, y: bbox.y, w: bbox.width, h: bbox.height } : null);
    if (!initial) return null;
    svg.setAttribute("viewBox", `${initial.x} ${initial.y} ${initial.w} ${initial.h}`);

    const view = { ...initial };
    let frozen = false;
    let panning = null;

    function apply() {
      svg.setAttribute("viewBox", `${view.x} ${view.y} ${view.w} ${view.h}`);
    }
    function reset() {
      Object.assign(view, initial);
      apply();
    }
    function zoomAt(clientX, clientY, factor) {
      const rect = svg.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const px = (clientX - rect.left) / rect.width;
      const py = (clientY - rect.top) / rect.height;
      const fx = view.x + view.w * px;
      const fy = view.y + view.h * py;
      const next = Math.min(Math.max(view.w * factor, initial.w / 40), initial.w * 8);
      const scale = next / view.w;
      view.w = next;
      view.h *= scale;
      view.x = fx - (fx - view.x) * scale;
      view.y = fy - (fy - view.y) * scale;
      apply();
    }

    function onWheel(event) {
      if (frozen) return;
      event.preventDefault();
      zoomAt(event.clientX, event.clientY, event.deltaY > 0 ? 1.15 : 1 / 1.15);
    }
    function onPointerDown(event) {
      if (frozen || event.button !== 0) return;
      panning = { x: event.clientX, y: event.clientY, vx: view.x, vy: view.y };
      svg.setPointerCapture?.(event.pointerId);
      svg.style.cursor = "grabbing";
    }
    function onPointerMove(event) {
      if (!panning) return;
      const rect = svg.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      view.x = panning.vx - ((event.clientX - panning.x) / rect.width) * view.w;
      view.y = panning.vy - ((event.clientY - panning.y) / rect.height) * view.h;
      apply();
    }
    function onPointerUp(event) {
      panning = null;
      svg.releasePointerCapture?.(event.pointerId);
      svg.style.cursor = frozen ? "" : "grab";
    }

    svg.addEventListener("wheel", onWheel, { passive: false });
    svg.addEventListener("pointerdown", onPointerDown);
    svg.addEventListener("pointermove", onPointerMove);
    svg.addEventListener("pointerup", onPointerUp);
    svg.addEventListener("pointercancel", onPointerUp);

    function setFrozen(next) {
      frozen = !!next;
      panning = null;
      svg.style.cursor = frozen ? "" : "grab";
      svg.style.touchAction = frozen ? "" : "none";
    }
    setFrozen(false);

    return { reset, setFrozen };
  }

  function safeBBox(svg) {
    try {
      return svg.getBBox();
    } catch {
      return null;
    }
  }

  function readViewBox(svg) {
    const raw = svg.getAttribute?.("viewBox");
    if (!raw) return null;
    const parts = raw
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
    return { x: parts[0], y: parts[1], w: parts[2], h: parts[3] };
  }

  // Inline whiteboard embedding. Each rendered diagram inside a `.mermaid`
  // container is replaced, at view time only, by a nested sandboxed iframe
  // hosting the Excalidraw whiteboard frame - the artifact file keeps its
  // Mermaid source and still renders plain diagrams when opened standalone or
  // exported. The index of the container among `.mermaid` elements in document
  // order is the diagram's identity; the server recovers the matching source
  // from the artifact file. This SDK owns their lifecycle during fullscreen
  // transitions.
  const whiteboardEmbeds = new Map(); // container -> { iframe, index }

  function mermaidContainerIndex(container) {
    return [...document.querySelectorAll(".mermaid")].indexOf(container);
  }

  function whiteboardEmbedHeightPx(svgRect) {
    const headerPx = 96;
    const min = 360;
    const max = Math.max(min, Math.round((window.innerHeight || 800) * 0.8));
    return Math.max(min, Math.min(Math.round(svgRect.height) + headerPx, max));
  }

  function embedWhiteboard(svg) {
    const container = svg.closest(".mermaid");
    if (!container) return;
    const existing = whiteboardEmbeds.get(container);
    if (existing && existing.iframe.isConnected) {
      existing.index = mermaidContainerIndex(container);
      return;
    }
    const index = mermaidContainerIndex(container);
    if (index < 0) return;
    const rect = svg.getBoundingClientRect();
    // Mermaid renders asynchronously; a zero-ish rect means this svg has not
    // been laid out yet. Skip it and retry shortly - layout completion does
    // not necessarily mutate the DOM again, so the observer alone is not a
    // guaranteed wake-up.
    if (rect.height < 40) {
      window.setTimeout(scheduleMermaidEnhance, 150);
      return;
    }
    const iframe = document.createElement("iframe");
    iframe.setAttribute("data-lavish-ui", "whiteboard-inline");
    iframe.setAttribute("title", "Excalidraw whiteboard");
    // Stricter than (and independent of) this artifact frame's own sandbox.
    iframe.setAttribute("sandbox", "allow-scripts allow-popups");
    iframe.src = whiteboardFrameSrc({ index, diagramId: svg.id || "" });
    iframe.style.cssText =
      `display:block;width:100%;height:${whiteboardEmbedHeightPx(rect)}px;border:1px solid rgba(128,128,128,.35);` +
      "border-radius:0;background:transparent";
    // The design snippet re-renders Mermaid inside the container on theme
    // changes, so the frame lives as a sibling: re-renders stay harmless
    // inside the hidden container instead of destroying the editor.
    container.style.display = "none";
    container.insertAdjacentElement("afterend", iframe);
    whiteboardEmbeds.set(container, { iframe, index, diagramId: svg.id || "" });
  }

  function whiteboardEmbedEntries() {
    return [...whiteboardEmbeds.values()].filter((entry) => entry.iframe.isConnected);
  }

  function whiteboardEntryByIndex(index) {
    return whiteboardEmbedEntries().find((entry) => entry.index === Number(index)) || null;
  }

  function whiteboardFrameSrc(entry) {
    const params = new URLSearchParams({
      diagramIndex: String(entry.index),
      diagramId: String(entry.diagramId || ""),
      // The frame's channel token is bound to this session, so the frame page
      // must be told which session it belongs to.
      key: String(sessionKey || ""),
    });
    return `/whiteboard-frame?${params}`;
  }

  // The editor's themed scrollbar inside the artifact too (#3305): square like Lyra, a 10px track,
  // a thumb inset 3px that darkens on hover and takes the theme's accent while dragged; Firefox gets
  // the thin variant. It goes in first and at zero specificity, so a scrollbar the artifact styles
  // itself still wins. The thumb is a mid grey because the page's own background is unknown.
  function installArtifactScrollbar() {
    if (document.querySelector('style[data-lavish-ui="scrollbar"]')) return;
    const style = document.createElement("style");
    style.setAttribute("data-lavish-ui", "scrollbar");
    style.textContent =
      ":where(*)::-webkit-scrollbar{width:10px;height:10px}" +
      ":where(*)::-webkit-scrollbar-track,:where(*)::-webkit-scrollbar-corner{background:transparent}" +
      ":where(*)::-webkit-scrollbar-thumb{background-color:oklch(0.6 0.02 325 / 45%);border:3px solid transparent;background-clip:padding-box}" +
      ":where(*)::-webkit-scrollbar-thumb:hover{background-color:oklch(0.6 0.02 325 / 75%);border-width:2px}" +
      ":where(*)::-webkit-scrollbar-thumb:active{background-color:var(--lavish-accent,oklch(0.586 0.253 17.585));border-width:2px}" +
      "@supports (-moz-appearance:none){:where(*){scrollbar-width:thin;scrollbar-color:oklch(0.6 0.02 325 / 55%) transparent}}";
    const head = document.head || document.documentElement;
    if (!head) return;
    if (typeof head.insertBefore === "function") head.insertBefore(style, head.firstChild || null);
    else head.appendChild(style);
  }
  // DaisyUI sets `:root{scrollbar-color}` (#3331). Chrome ignores ::-webkit-scrollbar wherever that
  // standard property applies, and it inherits, so every DaisyUI page - the Lavish design and
  // `lavish design --template` pages included - fell back to the browser's rounded scrollbar
  // tinted by the text colour: white on a dark page. On a page that loads DaisyUI, the root's value
  // goes back to auto, after DaisyUI, and Firefox gets the editor's thin colours instead.
  function usesDaisyUi() {
    if (document.querySelector('link[rel~="stylesheet"][href*="daisyui"]')) return true;
    return [...document.querySelectorAll("style")].some((style) =>
      String(style.textContent || "").includes("scrollbar-color:color-mix(in oklch,currentColor 35%,#0000)"),
    );
  }
  function resetDaisyUiScrollbar() {
    if (document.querySelector('style[data-lavish-ui="scrollbar-reset"]') || !usesDaisyUi()) return;
    const style = document.createElement("style");
    style.setAttribute("data-lavish-ui", "scrollbar-reset");
    style.textContent =
      ":root:root{scrollbar-color:auto}" +
      "@supports (-moz-appearance:none){:root:root{scrollbar-color:oklch(0.6 0.02 325 / 55%) transparent}}";
    (document.head || document.documentElement).appendChild(style);
  }
  // The page's own scrollbar track (#3777). Inside the editor's frame, Chrome draws the page
  // scrollbar from body's style and a transparent track shows the frame's white backdrop, so a dark
  // page got a white strip. The html/body track takes the page's own background instead, right
  // after the rules above (so it beats their transparent track) and still at zero specificity (so
  // a page's own scrollbar wins). It follows theme and class changes; a page with no background
  // keeps the transparent track, which is the white it already is.
  let pageTrackStyle = null;
  let pageTrackQueued = false;
  // A computed background, or "" when it is fully transparent.
  function opaqueColor(color) {
    return color && color !== "transparent" && !/^rgba\(.*,\s*0\)$/.test(color) && !/\/\s*0\)$/.test(color)
      ? color
      : "";
  }
  function pageBackground() {
    const color =
      opaqueColor(getComputedStyle(document.documentElement).backgroundColor) ||
      (document.body ? opaqueColor(getComputedStyle(document.body).backgroundColor) : "");
    // Only a plain colour function reaches the stylesheet.
    return /^[a-z-]+\([0-9a-z.,%\s/+-]+\)$/i.test(color) ? color : "";
  }
  function paintPageScrollbarTrack() {
    pageTrackQueued = false;
    const color = pageBackground();
    if (!pageTrackStyle) {
      if (!color) return;
      const base = document.querySelector('style[data-lavish-ui="scrollbar"]');
      if (!base || typeof base.after !== "function") return;
      pageTrackStyle = document.createElement("style");
      pageTrackStyle.setAttribute("data-lavish-ui", "scrollbar-track");
      base.after(pageTrackStyle);
    }
    pageTrackStyle.textContent = color
      ? ":where(html,body)::-webkit-scrollbar-track,:where(html,body)::-webkit-scrollbar-corner{background-color:" +
        color +
        "}"
      : "";
  }
  function queuePageScrollbarTrack() {
    if (pageTrackQueued) return;
    pageTrackQueued = true;
    (window.requestAnimationFrame || window.setTimeout)(() => paintPageScrollbarTrack());
  }
  function watchPageScrollbarTrack() {
    queuePageScrollbarTrack();
    window.addEventListener("load", queuePageScrollbarTrack, { once: true });
    if (typeof MutationObserver === "function") {
      const observer = new MutationObserver(queuePageScrollbarTrack);
      for (const el of [document.documentElement, document.body]) {
        if (el) observer.observe(el, { attributes: true, attributeFilter: ["class", "style", "data-theme"] });
      }
    }
    window.matchMedia?.("(prefers-color-scheme: dark)")?.addEventListener?.("change", queuePageScrollbarTrack);
    document.addEventListener(
      "transitionend",
      (event) => {
        if (event.propertyName === "background-color") queuePageScrollbarTrack();
      },
      true,
    );
  }
  // Cosmetic only: a page that refuses the style must never stop the SDK from starting.
  try {
    installArtifactScrollbar();
    resetDaisyUiScrollbar();
    watchPageScrollbarTrack();
  } catch {
    // The browser's own scrollbar stays.
  }

  window.addEventListener("message", (event) => {
    if (event.source !== parent) return;
    const msg = event.data || {};
    // While the chrome overlay edits a diagram fullscreen, its inline frame is
    // parked on about:blank so two editors never autosave the same sidecar;
    // resume reboots the frame, which re-inits from the latest saved scene.
    if (msg.type === "lavish:suspendWhiteboard") {
      const target = whiteboardEntryByIndex(msg.diagramIndex);
      if (target) target.iframe.src = "about:blank";
    }
    if (msg.type === "lavish:resumeWhiteboard") {
      const target = whiteboardEntryByIndex(msg.diagramIndex);
      if (target) target.iframe.src = whiteboardFrameSrc(target);
    }
    if (msg.type === "lavish:requestLayoutDiagnostics") scheduleLayoutAudit(true);
  });

  function enhanceMermaid() {
    for (const svg of findMermaidSvgs()) {
      embedWhiteboard(svg);
      if (mermaidViewports.has(svg)) continue;
      const viewport = createViewport(svg);
      if (viewport) {
        viewport.setFrozen(annotationMode);
        mermaidViewports.set(svg, viewport);
      }
    }
  }

  let mermaidEnhanceScheduled = false;
  function scheduleMermaidEnhance() {
    if (mermaidEnhanceScheduled) return;
    mermaidEnhanceScheduled = true;
    const run = () => {
      mermaidEnhanceScheduled = false;
      enhanceMermaid();
    };
    if (typeof window.requestAnimationFrame === "function") window.requestAnimationFrame(run);
    else window.setTimeout(run, 50);
  }

  function setMermaidFrozen(frozen) {
    for (const svg of findMermaidSvgs()) {
      mermaidViewports.get(svg)?.setFrozen(frozen);
    }
  }

  function closestElement(node) {
    if (!node) return document.body;
    if (node.nodeType === 1) return node;
    return node.parentElement || document.body;
  }

  function nodePath(node, root) {
    const path = [];
    let current = node;
    while (current && current !== root) {
      const parentNode = current.parentNode;
      if (!parentNode) break;
      path.unshift([...parentNode.childNodes].indexOf(current));
      current = parentNode;
    }
    return path;
  }

  function rangeBoundary(node, offset) {
    const el = closestElement(node);
    return {
      selector: selector(el),
      path: nodePath(node, el),
      offset: Number(offset) || 0,
    };
  }

  function textSelectionContext(selection) {
    if (!selection || selection.rangeCount === 0) return null;

    const range = selection.getRangeAt(0);
    const text = selection.toString().trim().replace(/\s+/g, " ");
    if (range.collapsed || !text) return null;

    const ancestor = closestElement(range.commonAncestorContainer);
    if (isLavishUi(ancestor) || isLavishAction(ancestor) || isInteractiveControl(ancestor)) return null;

    const commonAncestorSelector = selector(ancestor);
    const target = {
      type: "text-range",
      text,
      selector: commonAncestorSelector,
      commonAncestorSelector,
      start: rangeBoundary(range.startContainer, range.startOffset),
      end: rangeBoundary(range.endContainer, range.endOffset),
    };

    return {
      uid: "",
      selector: commonAncestorSelector,
      tag: "text",
      text: clipText(text, 240),
      target,
      element: ancestor,
      range: range.cloneRange(),
    };
  }

  function isLavishUi(el) {
    return !!(el && el.closest && el.closest("[data-lavish-ui]"));
  }

  function isLavishAction(el) {
    return !!(el && el.closest && el.closest("[data-lavish-action]"));
  }

  // Native interactive controls (radios, checkboxes, inputs, selects, buttons,
  // labels, disclosure summaries, editable regions, interactive ARIA widgets)
  // should toggle/focus/type natively instead of triggering annotation, just
  // like elements marked with data-lavish-action.
  function isInteractiveControl(el) {
    return isNativeInteractive(el);
  }

  function highlightElement(el) {
    if (!el) return;
    el.style.outline = "var(--lavish-annotate-outline,2px solid var(--lavish-accent,oklch(0.586 0.253 17.585)))";
    el.style.outlineOffset = "var(--lavish-annotate-offset,2px)";
  }

  function clearHighlight(el) {
    if (el) el.style.outline = "";
  }

  function clearTextHighlight() {
    if (!shadow) return;
    for (const el of [...shadow.querySelectorAll(".lavish-text-highlight")]) el.remove();
  }

  function highlightTextRange(range) {
    clearTextHighlight();
    const root = ensureShadow();
    for (const rect of [...range.getClientRects()]) {
      if (rect.width <= 0 || rect.height <= 0) continue;
      const mark = document.createElement("div");
      mark.className = "lavish-text-highlight";
      mark.style.left = rect.left + "px";
      mark.style.top = rect.top + "px";
      mark.style.width = rect.width + "px";
      mark.style.height = rect.height + "px";
      root.appendChild(mark);
    }
  }

  function setAnnotationMode(enabled) {
    annotationMode = !!enabled;
    let style = document.getElementById("lavish-cursor-style");
    if (annotationMode && !style) {
      style = document.createElement("style");
      style.id = "lavish-cursor-style";
      style.textContent =
        ":root{--lavish-accent:oklch(0.586 0.253 17.585);--lavish-annotate-outline:2px solid var(--lavish-accent);--lavish-annotate-offset:2px}*{cursor:default!important}:where(:is([role='button'],[role='checkbox'],[role='combobox'],[role='menuitem'],[role='menuitemcheckbox'],[role='menuitemradio'],[role='option'],[role='radio'],[role='switch'],[role='tab'],[role='treeitem']):not(a[href])),:where(:is([role='button'],[role='checkbox'],[role='combobox'],[role='menuitem'],[role='menuitemcheckbox'],[role='menuitemradio'],[role='option'],[role='radio'],[role='switch'],[role='tab'],[role='treeitem']):not(a[href])) *{cursor:pointer!important}:where(:is([role='button'],[role='checkbox'],[role='combobox'],[role='menuitem'],[role='menuitemcheckbox'],[role='menuitemradio'],[role='option'],[role='radio'],[role='switch'],[role='tab'],[role='treeitem']) a[href]),:where(:is([role='button'],[role='checkbox'],[role='combobox'],[role='menuitem'],[role='menuitemcheckbox'],[role='menuitemradio'],[role='option'],[role='radio'],[role='switch'],[role='tab'],[role='treeitem']) a[href]) *{cursor:default!important}[data-lavish-action],[data-lavish-action] *{cursor:pointer!important}input,textarea,[contenteditable]:not([contenteditable='false']){cursor:text!important}button,select,label,option,input[type='button'],input[type='submit'],input[type='reset'],input[type='checkbox'],input[type='radio'],input[type='file'],input[type='color'],input[type='range'],input[type='image']{cursor:pointer!important}";
      document.head.appendChild(style);
    }
    if (!annotationMode && style) style.remove();
    if (!annotationMode) closeCard();

    // Freeze Mermaid pan/zoom while annotating so nodes sit at stable screen
    // positions and a click resolves cleanly to one node instead of panning.
    setMermaidFrozen(annotationMode);
  }

  // An answer the artifact queues gets a check beside the control that sent it, once the chrome
  // says the answer is in the queue (#3241). Only the ack id crosses back, never the answer.
  function queuePrompt(prompt, options = {}) {
    // A reviewer note on the question this prompt answers goes with it (see Queue all below).
    const note = options.tag === "queue-all" ? "" : noteForElement(options.element || document.activeElement);
    const item = promptItem(appendNote(prompt, note), options);
    if (options.element) rememberQueuedAnchor(item, options.element);
    queuedPromptCount += 1;
    const ack = "q" + ++queuedAckSequence;
    // During Queue all the bar's status line confirms the batch, instead of a check chasing each
    // question's button down the page.
    pendingQueuedAcks.set(ack, queueAllAckAnchor || options.element || document.activeElement || document.body);
    if (pendingQueuedAcks.size > 20) pendingQueuedAcks.delete(pendingQueuedAcks.keys().next().value);
    postArtifactMessage("lavish:queuePrompt", { prompt: { ...item, _lavishAck: ack } });
  }

  // The card's own notes need no check: the card closes, and the chrome's dock answers instead.
  function queueCardPrompt(prompt, options) {
    postArtifactMessage("lavish:queuePrompt", { prompt: promptItem(prompt, options) });
  }

  // A form answers through its submit button, so the check goes beside that.
  function queuedCheckAnchor(origin) {
    if (!origin || typeof origin.getBoundingClientRect !== "function" || origin === document.body) return null;
    if (origin.tagName === "FORM" && typeof origin.querySelector === "function") {
      const submit = origin.querySelector('button:not([type]), button[type="submit"], input[type="submit"]');
      return submit || origin;
    }
    return origin;
  }

  function showQueuedCheck(origin) {
    const anchor = queuedCheckAnchor(origin);
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    if (!rect.width && !rect.height) return;
    const root = ensureShadow();
    for (const old of [...root.querySelectorAll(".lavish-queued-check")]) old.remove();
    const check = document.createElement("div");
    check.className = "lavish-queued-check";
    check.setAttribute("role", "status");
    check.innerHTML =
      '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg><span>Queued</span>';
    root.appendChild(check);
    const fitsRight = rect.right + 8 + check.offsetWidth <= window.innerWidth - 8;
    check.style.left = (fitsRight ? rect.right + 8 : Math.max(8, rect.left)) + "px";
    check.style.top = (fitsRight ? rect.top + rect.height / 2 - check.offsetHeight / 2 : rect.bottom + 6) + "px";
    setTimeout(() => check.classList.add("is-leaving"), 1800);
    setTimeout(() => check.remove(), 2100);
  }

  // A mark is an annotation that waits in the message box as a numbered chip, so several blocks
  // can be marked and then talked about in one message (#3241). The chrome decides when it goes.
  function addMark(prompt, options = {}) {
    postArtifactMessage("lavish:addMark", { prompt: promptItem(prompt, { ...options, queueKey: "" }) });
  }

  function promptItem(prompt, options = {}) {
    const originElement = options.element || document.activeElement || document.body;
    /** @type {{ uid: string, prompt: string, selector: string, tag: string, text: string, target?: unknown, attachments?: Array<{ id: string, name?: string }>, _lavishQueueKey?: string }} */
    const item = {
      ...context(originElement),
      prompt: String(prompt || ""),
    };
    const queueKey = typeof deriveQueueKey === "function" ? deriveQueueKey(originElement, options) : "";
    if (queueKey) item._lavishQueueKey = String(queueKey);

    if (options.uid) item.uid = String(options.uid);
    if (options.selector) item.selector = String(options.selector);
    if (options.tag) item.tag = String(options.tag);
    if (options.text) item.text = String(options.text);
    if (options.target) item.target = options.target;
    // TOON rather than indented JSON: the same data in fewer tokens for the agent (#3834).
    if (options.data) item.prompt += "\n\nContext data:\n" + encodeToon(options.data);
    // Attach only the client-controllable fields (server-vetted id + display name);
    // the chrome forwards these and the server re-resolves each id (see queuePrompts).
    if (Array.isArray(options.attachments) && options.attachments.length) {
      const attachments = options.attachments
        .filter((attachment) => attachment && attachment.id)
        .map((attachment) =>
          attachment.name
            ? { id: String(attachment.id), name: String(attachment.name) }
            : { id: String(attachment.id) },
        );
      if (attachments.length) item.attachments = attachments;
    }
    return item;
  }

  function sendQueuedPrompts() {
    postArtifactMessage("lavish:sendQueuedPrompts");
  }

  function endSession() {
    postArtifactMessage("lavish:endSession");
  }

  function snapshot() {
    const lines = [];

    function walk(el, depth) {
      if (!(el instanceof Element) || depth > 6 || isLavishUi(el)) return;

      const c = context(el, { withSelector: false });
      const name = c.text ? ' "' + clipText(c.text, 80).replace(/"/g, "'") + '"' : "";
      lines.push("  ".repeat(depth) + "uid=" + c.uid + " " + c.tag + name);
      for (const child of el.children) walk(child, depth + 1);
    }

    walk(document.body, 0);
    return lines.join("\n");
  }

  const layoutAuditSettleMs = 180;
  const layoutAuditMaxWaitMs = 2000;
  const layoutAuditAnimationMaxWaitMs = 4000;
  const layoutAuditStableSampleMs = 120;
  let layoutAuditTimer = 0;
  let layoutAuditRun = 0;
  let lastLayoutAuditSignature = null;
  let layoutAuditPublishRequested = false;
  let layoutAuditPassSequence = 0;

  function toPixelNumber(value) {
    const parsed = Number.parseFloat(String(value || "0"));
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function roundedOverflowPx(value) {
    return Math.round(Math.max(0, value) * 10) / 10;
  }

  function elementText(el) {
    return String(el?.innerText || el?.textContent || "")
      .trim()
      .replace(/\s+/g, " ");
  }

  function directText(el) {
    return [...(el?.childNodes || [])]
      .filter((node) => node.nodeType === 3)
      .map((node) => String(node.textContent || ""))
      .join(" ")
      .trim()
      .replace(/\s+/g, " ");
  }

  function isRequiredControl(el) {
    if (!el?.matches?.("button,input,select,textarea,a[href],summary,[data-lavish-action],[role]")) return false;
    if (el.matches("input[type='hidden'],[disabled],[aria-disabled='true']")) return false;
    if (!el.hasAttribute("role")) return true;
    return new Set(["button", "link", "checkbox", "radio", "switch", "textbox", "combobox"]).has(
      String(el.getAttribute("role") || "").toLowerCase(),
    );
  }

  function isSemanticTextBoundary(el) {
    return Boolean(
      el?.matches?.(
        "p,h1,h2,h3,h4,h5,h6,button,label,a[href],li,dt,dd,th,td,legend,figcaption,summary,[role='button'],[role='link'],[role='alert'],[role='status']",
      ),
    );
  }

  function hasSemanticTextBoundaryAncestor(el) {
    let node = el?.parentElement;
    while (node && node !== document.body && node !== document.documentElement) {
      if (isSemanticTextBoundary(node)) return true;
      node = node.parentElement;
    }
    return false;
  }

  function auditedText(el) {
    return isSemanticTextBoundary(el) ? elementText(el) : directText(el);
  }

  function rectArea(rect) {
    return Math.max(0, rect.width) * Math.max(0, rect.height);
  }

  function isVisibleForLayoutAudit(el, rect = el.getBoundingClientRect()) {
    if (!el || isLavishUi(el) || rect.width <= 0 || rect.height <= 0) return false;
    let node = el;
    while (node && node.nodeType === 1) {
      const style = getComputedStyle(node);
      const opacity = Number.parseFloat(style.opacity || "1");
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        style.contentVisibility === "hidden" ||
        (Number.isFinite(opacity) && opacity <= 0.01)
      ) {
        return false;
      }
      node = node.parentElement;
    }
    return true;
  }

  function isIntentionalHorizontalScroller(el) {
    if (!el || el === document.body || el === document.documentElement) return false;
    const overflowX = getComputedStyle(el).overflowX;
    return overflowX === "auto" || overflowX === "scroll";
  }

  function isIntentionalVerticalScroller(el) {
    if (!el || el === document.body || el === document.documentElement) return false;
    const overflowY = getComputedStyle(el).overflowY;
    return overflowY === "auto" || overflowY === "scroll";
  }

  function hasIntentionalHorizontalScrollerAncestor(el) {
    let node = el;
    while (node && node.nodeType === 1 && node !== document.body && node !== document.documentElement) {
      if (isIntentionalHorizontalScroller(node)) return true;
      node = node.parentElement;
    }
    return false;
  }

  function hasReachableVerticalScrollerAncestor(el) {
    let node = el?.parentElement;
    while (node && node !== document.body && node !== document.documentElement) {
      if (isIntentionalVerticalScroller(node)) {
        const rect = node.getBoundingClientRect();
        if (rect.bottom > 0 && rect.top < (window.innerHeight || 0)) return true;
      }
      node = node.parentElement;
    }
    return false;
  }

  function rootVerticalScrollLocked() {
    const values = [document.documentElement, document.body]
      .filter(Boolean)
      .map((node) => getComputedStyle(node).overflowY);
    return values.some((value) => value === "hidden" || value === "clip");
  }

  function paddingBoxRect(el) {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return {
      left: rect.left + toPixelNumber(style.borderLeftWidth),
      right: rect.right - toPixelNumber(style.borderRightWidth),
      top: rect.top + toPixelNumber(style.borderTopWidth),
      bottom: rect.bottom - toPixelNumber(style.borderBottomWidth),
    };
  }

  function textNodesForAudit(el) {
    const descendants = isSemanticTextBoundary(el);
    const nodes = [];
    const pending = [...(el?.childNodes || [])];
    while (pending.length > 0) {
      const node = pending.shift();
      if (!node) continue;
      if (node.nodeType === 3) {
        if (String(node.textContent || "").trim()) nodes.push(node);
      } else if (descendants && node.nodeType === 1) {
        pending.unshift(...(node.childNodes || []));
      }
    }
    return nodes;
  }

  function textFragmentsForAudit(el) {
    const fragments = [];
    for (const textNode of textNodesForAudit(el)) {
      const range = document.createRange();
      range.selectNodeContents(textNode);
      fragments.push(...[...range.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0));
      range.detach?.();
    }
    return fragments;
  }

  function isIntentionalTextTruncation(style) {
    return style.textOverflow === "ellipsis" || Number.parseInt(style.webkitLineClamp || "0", 10) > 0;
  }

  function hasVisualMask(style) {
    const maskImage = String(style.maskImage || style.webkitMaskImage || "none").toLowerCase();
    const clipPath = String(style.clipPath || "none").toLowerCase();
    return (maskImage !== "none" && maskImage !== "") || (clipPath !== "none" && clipPath !== "");
  }

  function isRoundedOverflowMask(style) {
    const clips =
      style.overflowX === "hidden" ||
      style.overflowX === "clip" ||
      style.overflowY === "hidden" ||
      style.overflowY === "clip";
    if (!clips) return false;
    return [
      style.borderTopLeftRadius,
      style.borderTopRightRadius,
      style.borderBottomRightRadius,
      style.borderBottomLeftRadius,
    ].some((value) => toPixelNumber(value) > 0);
  }

  function isDiagramLayoutElement(el) {
    return Boolean(el?.closest?.(".mermaid,svg,[data-lavish-ui]"));
  }

  function hasVisualMaskAncestor(el) {
    let node = el;
    while (node && node.nodeType === 1) {
      const style = getComputedStyle(node);
      if (hasVisualMask(style) || isRoundedOverflowMask(style)) return true;
      node = node.parentElement;
    }
    return false;
  }

  function clippingBoundariesFor(el) {
    const boundaries = [];
    let node = el?.parentElement;
    while (node && node !== document.body && node !== document.documentElement) {
      const style = getComputedStyle(node);
      const axes = [];
      if (style.overflowX === "hidden" || style.overflowX === "clip") axes.push("horizontal");
      if (style.overflowY === "hidden" || style.overflowY === "clip") axes.push("vertical");
      if (axes.length > 0 && !hasVisualMask(style) && !isRoundedOverflowMask(style)) {
        boundaries.push({ el: node, box: paddingBoxRect(node), axes });
      }
      node = node.parentElement;
    }
    return boundaries;
  }

  function isStandardVisuallyHidden(el, style, rect) {
    const positioned = style.position === "absolute" || style.position === "fixed";
    const clipped = style.overflowX === "hidden" || style.overflowX === "clip";
    const legacyClip = String(style.clip || "").toLowerCase();
    const clipPath = String(style.clipPath || "").toLowerCase();
    const hasClip = legacyClip !== "auto" || (clipPath !== "none" && clipPath !== "");
    return positioned && clipped && rect.width <= 2 && rect.height <= 2 && (style.whiteSpace === "nowrap" || hasClip);
  }

  function hasStandardVisuallyHiddenAncestor(el) {
    let node = el;
    while (node && node.nodeType === 1) {
      const rect = node.getBoundingClientRect();
      if (isStandardVisuallyHidden(node, getComputedStyle(node), rect)) return true;
      node = node.parentElement;
    }
    return false;
  }

  function isExcludedLayoutAuditElement(el) {
    return isDiagramLayoutElement(el) || hasVisualMaskAncestor(el) || hasStandardVisuallyHiddenAncestor(el);
  }

  function collectLayoutAuditElements() {
    return [...(document.body?.querySelectorAll("*") || [])]
      .filter((el) => el instanceof Element && !isLavishUi(el))
      .slice(0, 800);
  }

  function pushLayoutFinding(findings, seen, finding) {
    if (finding.severity !== "error") return;
    const selectorValue = finding.selector || "";
    const axis = finding.axis === "vertical" ? "vertical" : "horizontal";
    const key = `${finding.kind}:${selectorValue}:${axis}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({
      selector: selectorValue,
      kind: String(finding.kind || "layout-failure"),
      axis,
      overflowPx: roundedOverflowPx(finding.overflowPx),
      viewportWidth: Math.round(Number(finding.viewportWidth) || window.innerWidth || 0),
      severity: "error",
    });
  }

  function auditSevereTextOverflow(el, viewportWidth, findings, seen, animationTargets, failedRoots) {
    if (el === document.body || el === document.documentElement) return;
    if (isExcludedLayoutAuditElement(el)) return;
    if (!auditedText(el)) return;
    if (!isSemanticTextBoundary(el) && hasSemanticTextBoundaryAncestor(el)) return;
    if (failedRoots.some((root) => root.contains(el))) return;
    if (isAnimationAssociatedWithElement(el, animationTargets)) return;

    const rect = el.getBoundingClientRect();
    if (!isVisibleForLayoutAudit(el, rect)) return;
    const style = getComputedStyle(el);
    const fragments = textFragmentsForAudit(el);
    let severe = classifySevereTextOverflow({
      fragments,
      box: paddingBoxRect(el),
      overflowX: style.overflowX,
      overflowY: style.overflowY,
      isTruncated: isIntentionalTextTruncation(style),
      isVisuallyHidden: false,
    });
    let failureRoot = el;
    for (const boundary of clippingBoundariesFor(el)) {
      const ancestorFailure = classifySevereTextOverflow({
        fragments,
        box: boundary.box,
        overflowX: boundary.axes.includes("horizontal") ? "hidden" : "auto",
        overflowY: boundary.axes.includes("vertical") ? "hidden" : "auto",
        isTruncated: isIntentionalTextTruncation(style),
        isVisuallyHidden: false,
      });
      if (ancestorFailure && (!severe || ancestorFailure.overflowPx > severe.overflowPx)) {
        severe = ancestorFailure;
        failureRoot = boundary.el;
      }
    }
    if (!severe) return;

    failedRoots.push(failureRoot);
    pushLayoutFinding(findings, seen, {
      selector: selector(failureRoot),
      kind: severe.kind,
      axis: severe.axis,
      overflowPx: severe.overflowPx,
      viewportWidth,
      severity: "error",
    });
  }

  function materiallyEscapesViewport(rect, viewportWidth, minOutsidePx) {
    return classifyMaterialRectEscape({
      rect,
      boundary: { left: 0, right: viewportWidth, top: 0, bottom: window.innerHeight || 0 },
      axes: ["horizontal"],
      minOutsidePx,
    });
  }

  function elementHasMaterialViewportEscape(el, viewportWidth, animationTargets) {
    if (hasIntentionalHorizontalScrollerAncestor(el)) return false;
    if (isAnimationAssociatedWithElement(el, animationTargets)) return false;
    if (isExcludedLayoutAuditElement(el)) return false;
    if (!isSemanticTextBoundary(el) && hasSemanticTextBoundaryAncestor(el)) return false;

    const rect = el.getBoundingClientRect();
    if (!isVisibleForLayoutAudit(el, rect)) return false;
    const style = getComputedStyle(el);
    const positioned = style.position === "absolute" || style.position === "fixed" || style.position === "sticky";
    if (positioned && !isRequiredControl(el)) return false;
    if (isRequiredControl(el)) {
      return materiallyEscapesViewport(rect, viewportWidth, 4)?.side === "end";
    }
    if (!auditedText(el)) return false;
    const materialPx = Math.max(24, viewportWidth * 0.05);
    return textFragmentsForAudit(el).some(
      (fragment) => materiallyEscapesViewport(fragment, viewportWidth, materialPx)?.side === "end",
    );
  }

  function auditUnreachableLeftText(el, viewportWidth, findings, seen, animationTargets) {
    if (hasIntentionalHorizontalScrollerAncestor(el)) return;
    if (isAnimationAssociatedWithElement(el, animationTargets)) return;
    if (isExcludedLayoutAuditElement(el)) return;
    if (!isSemanticTextBoundary(el) && hasSemanticTextBoundaryAncestor(el)) return;
    if (!auditedText(el)) return;
    const rect = el.getBoundingClientRect();
    if (!isVisibleForLayoutAudit(el, rect)) return;
    const style = getComputedStyle(el);
    if (["absolute", "fixed", "sticky"].includes(style.position) && !isRequiredControl(el)) return;
    const materialPx = Math.max(24, viewportWidth * 0.05);
    let escape = null;
    for (const fragment of textFragmentsForAudit(el)) {
      const candidate = materiallyEscapesViewport(fragment, viewportWidth, materialPx);
      if (candidate?.side === "start" && (!escape || candidate.overflowPx > escape.overflowPx)) escape = candidate;
    }
    if (!escape) return;
    pushLayoutFinding(findings, seen, {
      selector: selector(el),
      kind: "viewport-unreachable-content",
      axis: "horizontal",
      overflowPx: escape.overflowPx,
      viewportWidth,
      severity: "error",
    });
  }

  function auditRequiredControlBounds(el, viewportWidth, findings, seen, animationTargets, failedRoots) {
    if (!isRequiredControl(el) || isExcludedLayoutAuditElement(el)) return;
    if (isAnimationAssociatedWithElement(el, animationTargets)) return;
    const rect = el.getBoundingClientRect();
    if (!isVisibleForLayoutAudit(el, rect)) return;

    let clipped = null;
    for (const boundary of clippingBoundariesFor(el)) {
      const escape = classifyMaterialRectEscape({ rect, boundary: boundary.box, axes: boundary.axes });
      if (escape && (!clipped || escape.overflowPx > clipped.escape.overflowPx)) clipped = { boundary, escape };
    }
    if (clipped && !failedRoots.some((root) => root === clipped.boundary.el || root.contains(clipped.boundary.el))) {
      failedRoots.push(clipped.boundary.el);
      pushLayoutFinding(findings, seen, {
        selector: selector(clipped.boundary.el),
        kind: "clipped-control",
        axis: clipped.escape.axis,
        overflowPx: clipped.escape.overflowPx,
        viewportWidth,
        severity: "error",
      });
    }

    const horizontal = hasIntentionalHorizontalScrollerAncestor(el)
      ? null
      : materiallyEscapesViewport(rect, viewportWidth, 4);
    if (horizontal?.side === "start") {
      pushLayoutFinding(findings, seen, {
        selector: selector(el),
        kind: "viewport-unreachable-control",
        axis: "horizontal",
        overflowPx: horizontal.overflowPx,
        viewportWidth,
        severity: "error",
      });
    }

    const style = getComputedStyle(el);
    const fixedToViewport = style.position === "fixed" || style.position === "sticky";
    const lockedToViewport = rootVerticalScrollLocked() && !hasReachableVerticalScrollerAncestor(el);
    const scrollY = Number(window.scrollY || window.pageYOffset || 0);
    const verticalRect =
      fixedToViewport || lockedToViewport
        ? rect
        : {
            top: rect.top + scrollY,
            bottom: rect.bottom + scrollY,
            height: rect.height,
          };
    const verticalBoundary =
      fixedToViewport || lockedToViewport
        ? { top: 0, bottom: window.innerHeight || 0 }
        : { top: 0, bottom: document.documentElement.scrollHeight };
    const vertical = classifyMaterialRectEscape({
      rect: verticalRect,
      boundary: verticalBoundary,
      axes: ["vertical"],
    });
    if (vertical) {
      pushLayoutFinding(findings, seen, {
        selector: selector(el),
        kind: "viewport-unreachable-control",
        axis: "vertical",
        overflowPx: vertical.overflowPx,
        viewportWidth,
        severity: "error",
      });
    }
  }

  function backgroundIsOpaque(el) {
    const style = getComputedStyle(el);
    if (Number.parseFloat(style.opacity || "1") < 0.95) return false;
    const color = String(style.backgroundColor || "")
      .trim()
      .toLowerCase();
    if (!color || color === "transparent") return false;
    const rgba = color.match(/^rgba?\(([^)]+)\)$/);
    if (!rgba) return false;
    const parts = rgba[1].split(/[\s,/]+/).filter(Boolean);
    if (parts.length < 4) return true;
    const alpha = Number(parts[3]);
    return Number.isFinite(alpha) && alpha >= 0.95;
  }

  function effectiveOpacityTo(node, stopParent) {
    let opacity = 1;
    let current = node;
    while (current && current !== stopParent) {
      const value = Number.parseFloat(getComputedStyle(current).opacity || "1");
      if (Number.isFinite(value)) opacity *= value;
      current = current.parentElement;
    }
    return opacity;
  }

  function opaqueSiblingBlocker(el, point, animationTargets) {
    const top = document.elementFromPoint(point.x, point.y);
    if (!(top instanceof Element) || top === el || el.contains(top) || top.contains(el) || isLavishUi(top)) return null;

    const targetAncestors = [];
    let targetNode = el;
    while (targetNode && targetNode !== document.body && targetNode !== document.documentElement) {
      targetAncestors.push(targetNode);
      targetNode = targetNode.parentElement;
    }

    let node = top;
    let foundOpaqueSurface = false;
    while (node && node !== document.body && node !== document.documentElement) {
      if (isAnimationAssociatedWithElement(node, animationTargets)) return null;
      if (backgroundIsOpaque(node)) foundOpaqueSurface = true;
      const siblingOf = targetAncestors.find((target) => target.parentElement === node.parentElement);
      if (siblingOf && foundOpaqueSurface && effectiveOpacityTo(top, node.parentElement) >= 0.95) return node;
      node = node.parentElement;
    }
    return null;
  }

  function fragmentSamplePoints(fragment) {
    const xs = [0.2, 0.5, 0.8];
    const ys = [0.2, 0.5, 0.8];
    return xs.flatMap((xRatio) =>
      ys.map((yRatio) => ({
        x: fragment.left + fragment.width * xRatio,
        y: fragment.top + fragment.height * yRatio,
      })),
    );
  }

  function auditSevereTextOcclusion(elements, viewportWidth, findings, seen, animationTargets) {
    const candidates = elements
      .filter((el) => !isExcludedLayoutAuditElement(el))
      .filter((el) => {
        const text = auditedText(el);
        return text.length >= 8 || (text.length > 0 && isRequiredControl(el));
      })
      .filter((el) => isSemanticTextBoundary(el) || !hasSemanticTextBoundaryAncestor(el))
      .filter((el) => isVisibleForLayoutAudit(el))
      .filter((el) => getComputedStyle(el).position === "static")
      .filter((el) => !isAnimationAssociatedWithElement(el, animationTargets))
      .slice(0, 200);
    const failedRoots = [];

    for (const el of candidates) {
      if (failedRoots.some((root) => root.contains(el))) continue;
      const blockers = new Map();
      let totalSamples = 0;
      for (const fragment of textFragmentsForAudit(el)) {
        if (rectArea(fragment) < 16) continue;
        for (const point of fragmentSamplePoints(fragment)) {
          if (point.x < 0 || point.y < 0 || point.x > viewportWidth || point.y > window.innerHeight) continue;
          totalSamples += 1;
          const blocker = opaqueSiblingBlocker(el, point, animationTargets);
          if (blocker) blockers.set(blocker, (blockers.get(blocker) || 0) + 1);
        }
      }
      const occludedSamples = Math.max(0, ...blockers.values());
      if (!isNearTotalOcclusion({ occludedSamples, totalSamples })) continue;
      failedRoots.push(el);
      pushLayoutFinding(findings, seen, {
        selector: selector(el),
        kind: "overlapping-text",
        axis: "horizontal",
        overflowPx: 0,
        viewportWidth,
        severity: "error",
      });
    }
  }

  function auditLayout() {
    const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 0;
    const findings = [];
    const seen = new Set();
    const elements = collectLayoutAuditElements();
    const animationTargets = activeAnimationTargets();
    const pageOverflowPx = document.documentElement.scrollWidth - viewportWidth;
    const escapedContent = elements.some((el) => elementHasMaterialViewportEscape(el, viewportWidth, animationTargets));
    if (isMaterialPageOverflow({ overflowPx: pageOverflowPx, viewportWidth, hasEscapedContent: escapedContent })) {
      pushLayoutFinding(findings, seen, {
        selector: "html",
        kind: "page-horizontal-overflow",
        axis: "horizontal",
        overflowPx: pageOverflowPx,
        viewportWidth,
        severity: "error",
      });
    }

    const failedClippingRoots = [];
    for (const el of elements) {
      auditRequiredControlBounds(el, viewportWidth, findings, seen, animationTargets, failedClippingRoots);
    }
    for (const el of elements) {
      auditUnreachableLeftText(el, viewportWidth, findings, seen, animationTargets);
    }
    for (const el of elements) {
      auditSevereTextOverflow(el, viewportWidth, findings, seen, animationTargets, failedClippingRoots);
    }
    auditSevereTextOcclusion(elements, viewportWidth, findings, seen, animationTargets);
    return findings;
  }

  function waitForDocumentFontsReady() {
    try {
      if (document.fonts?.ready) return document.fonts.ready.catch(() => {});
    } catch {
      // Ignore font readiness failures. The ResizeObserver settle below is still a safety net.
    }
    return Promise.resolve();
  }

  function waitForAnimationFrames(count) {
    return new Promise((resolve) => {
      function step(remaining) {
        if (remaining <= 0) {
          resolve();
          return;
        }
        const next = () => step(remaining - 1);
        if (window.requestAnimationFrame) {
          window.requestAnimationFrame(next);
        } else {
          window.setTimeout(next, 16);
        }
      }
      step(count);
    });
  }

  function waitForResizeObserverSettle() {
    return new Promise((resolve) => {
      let observer = null;
      let settleTimer = 0;
      let maxTimer = 0;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        if (settleTimer) window.clearTimeout(settleTimer);
        if (maxTimer) window.clearTimeout(maxTimer);
        if (observer) observer.disconnect();
        resolve();
      };
      const scheduleFinish = () => {
        if (settleTimer) window.clearTimeout(settleTimer);
        settleTimer = window.setTimeout(finish, layoutAuditSettleMs);
      };

      if (typeof ResizeObserver !== "undefined") {
        observer = new ResizeObserver(scheduleFinish);
        const observed = [document.documentElement, document.body, ...[...(document.body?.querySelectorAll("*") || [])]]
          .filter(Boolean)
          .slice(0, 800);
        for (const el of observed) observer.observe(el);
      }

      scheduleFinish();
      maxTimer = window.setTimeout(finish, layoutAuditMaxWaitMs);
    });
  }

  function waitForDomHydrationQuiescence() {
    return new Promise((resolve) => {
      if (typeof MutationObserver === "undefined" || !document.documentElement) {
        resolve(false);
        return;
      }
      let observer = null;
      let settleTimer = 0;
      let maxTimer = 0;
      let done = false;
      const finish = (quiescent) => {
        if (done) return;
        done = true;
        if (settleTimer) window.clearTimeout(settleTimer);
        if (maxTimer) window.clearTimeout(maxTimer);
        observer?.disconnect();
        resolve(quiescent);
      };
      const scheduleFinish = () => {
        if (settleTimer) window.clearTimeout(settleTimer);
        settleTimer = window.setTimeout(() => finish(true), layoutAuditSettleMs);
      };

      observer = new MutationObserver(scheduleFinish);
      observer.observe(document.documentElement, {
        attributes: true,
        characterData: true,
        childList: true,
        subtree: true,
      });
      scheduleFinish();
      maxTimer = window.setTimeout(() => finish(false), layoutAuditMaxWaitMs);
    });
  }

  function animationTarget(animation) {
    const target = /** @type {any} */ (animation.effect)?.target;
    if (target instanceof Element) return target;
    return target?.element instanceof Element ? target.element : null;
  }

  function activeDocumentAnimations() {
    if (typeof document.getAnimations !== "function") return [];
    return document
      .getAnimations()
      .filter((animation) => ["running", "pending"].includes(String(animation.playState)))
      .filter((animation) => !isLavishUi(animationTarget(animation)));
  }

  function activeAnimationTargets() {
    return activeDocumentAnimations().map(animationTarget).filter(Boolean);
  }

  function isAnimationAssociatedWithElement(el, targets) {
    return targets.some((target) => target === el || target.contains(el) || el.contains(target));
  }

  async function waitForFiniteAnimationsSettle() {
    const finite = activeDocumentAnimations().filter((animation) => {
      const endTime = Number(animation.effect?.getComputedTiming?.().endTime);
      return Number.isFinite(endTime);
    });
    // Infinite animations are allowed to continue while the audit reports stable findings that
    // are unrelated to their targets. Completeness only waits for finite animations to settle;
    // active animation targets are still used by the audit to suppress motion-associated noise.
    if (finite.length === 0) return true;

    let settled = false;
    await Promise.race([
      Promise.all(finite.map((animation) => animation.finished.catch(() => {}))).then(() => {
        settled = true;
      }),
      new Promise((resolve) => window.setTimeout(resolve, layoutAuditAnimationMaxWaitMs)),
    ]);
    if (!settled) {
      for (const animation of finite) {
        animation.finished.then(
          () => scheduleLayoutAudit(),
          () => scheduleLayoutAudit(),
        );
      }
    }
    return settled;
  }

  // A diagnostic pass reports its own completeness. An incomplete pass is uncertainty, never
  // evidence that a previously detected failure is gone - the inbox preserves prior warnings as
  // `unverified` instead of clearing them.
  function publishLayoutAudit(findings, complete, targetPresenceComplete = false) {
    const severe = findings.filter((finding) => finding?.severity === "error");
    const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 0;
    const signature = JSON.stringify({ complete, targetPresenceComplete, viewportWidth, severe });
    if (!layoutAuditPublishRequested && signature === lastLayoutAuditSignature) return;
    layoutAuditPublishRequested = false;
    lastLayoutAuditSignature = signature;
    postArtifactMessage("lavish:layoutDiagnostics", {
      complete,
      artifact_revision: artifactRevision,
      artifact_pass_sequence: ++layoutAuditPassSequence,
      target_presence_complete: targetPresenceComplete === true,
      viewport_width: viewportWidth,
      findings: severe,
    });
  }

  async function runLayoutAudit(runId) {
    await waitForDocumentFontsReady();
    await waitForResizeObserverSettle();
    const animationsSettled = await waitForFiniteAnimationsSettle();
    await waitForAnimationFrames(2);
    if (runId !== layoutAuditRun) return;

    const first = auditLayout();
    await new Promise((resolve) => window.setTimeout(resolve, layoutAuditStableSampleMs));
    await waitForAnimationFrames(2);
    if (runId !== layoutAuditRun) return;
    const second = auditLayout();
    const domHydrationQuiescent = await waitForDomHydrationQuiescence();
    if (runId !== layoutAuditRun) return;
    const final = domHydrationQuiescent ? auditLayout() : second;
    const targetPresenceComplete = document.readyState === "complete" && domHydrationQuiescent;
    publishLayoutAudit(
      findStableLayoutFindings(domHydrationQuiescent ? second : first, final),
      animationsSettled && targetPresenceComplete,
      targetPresenceComplete,
    );
  }

  function scheduleLayoutAudit(publishRequested = false) {
    if (publishRequested) layoutAuditPublishRequested = true;
    if (layoutAuditTimer) window.clearTimeout(layoutAuditTimer);
    const runId = ++layoutAuditRun;
    layoutAuditTimer = window.setTimeout(() => {
      runLayoutAudit(runId).catch(() => {
        if (runId === layoutAuditRun) publishLayoutAudit([], false);
      });
    }, 50);
  }

  function startLayoutAudit() {
    scheduleLayoutAudit();
    window.addEventListener("load", () => scheduleLayoutAudit(), { once: true });
    window.addEventListener("resize", () => scheduleLayoutAudit(), { passive: true });
    window.addEventListener("animationend", () => scheduleLayoutAudit(), { passive: true });
    window.addEventListener("transitionend", () => scheduleLayoutAudit(), { passive: true });
  }

  // The narrow fatal path. A local subresource the artifact declares but the server cannot serve
  // makes the review unusable rather than merely mislaid, so it bypasses the passive inbox. Only
  // same-document (relative or /artifact/-rooted) references count; a remote CDN outage is the
  // viewer's network, not a defect in the artifact.
  function reportLocalAssetFailure(event) {
    const el = event.target;
    if (!(el instanceof Element) || isLavishUi(el)) return;
    const tag = String(el.tagName || "").toLowerCase();
    if (!["img", "script", "link", "source", "video", "audio", "iframe"].includes(tag)) return;
    const raw = String(el.getAttribute("src") || el.getAttribute("href") || "");
    if (!raw) return;
    let resolved;
    try {
      resolved = new URL(raw, document.baseURI);
    } catch {
      return;
    }
    if (resolved.origin !== window.location.origin) return;
    postArtifactMessage("lavish:artifactAssetFailure", {
      detail: "<" + tag + "> could not load " + resolved.pathname,
    });
  }

  window.addEventListener("error", reportLocalAssetFailure, true);

  // ---------------------------------------------------------------------------
  // Review-context preservation. A live reload replaces this document wholesale, so anything the
  // user typed or answered inside it is lost unless the chrome replays it. Lavish only ever
  // replays state it owns: an open annotation card, and controls inside a `data-lavish-question`
  // scope (the documented Lavish input contract). Application-owned form state is left alone
  // because Lavish cannot tell an intentional reset from a preserved answer.
  // ---------------------------------------------------------------------------

  let activeCardContext = null;
  let reviewStateTimer = 0;
  let draftRestoreTimer = 0;
  const REVIEW_DRAFT_ANCHOR_SETTLE_MS = 1500;

  // A card the user opened ends the pending late restore for good, not just for the instant the
  // settle timer happens to fire: closing that card reports `card: null`, which retires the stored
  // draft, so a restore landing afterwards would put text the chrome no longer holds back on
  // screen and back into persistence over a card the user already dismissed.
  function cancelPendingDraftRestore() {
    if (!draftRestoreTimer) return;
    window.clearTimeout(draftRestoreTimer);
    draftRestoreTimer = 0;
  }

  function safeQuerySelector(selector) {
    try {
      return document.querySelector(String(selector || ""));
    } catch {
      return null;
    }
  }

  function lavishQuestionControls() {
    const entries = [];
    for (const scope of document.querySelectorAll("[data-lavish-question]")) {
      const question = String(scope.getAttribute("data-lavish-question") || "");
      const controls = [...scope.querySelectorAll("input,select,textarea")];
      controls.forEach((el, index) => {
        const control = /** @type {any} */ (el);
        const type = String(control.getAttribute("type") || control.type || "text").toLowerCase();
        if (["button", "submit", "reset", "file", "image", "password"].includes(type)) return;
        if (entries.length >= 200) return;
        entries.push({
          el: control,
          key: [
            question,
            String(control.getAttribute("name") || control.id || ""),
            type,
            String(control.getAttribute("value") || ""),
          ]
            .join("|")
            .slice(0, 300),
          index,
          question,
          type,
        });
      });
    }
    return entries;
  }

  function collectReviewState() {
    const card = shadow ? shadow.querySelector(".lavish-annotation-card") : null;
    const textarea = card ? card.querySelector("textarea") : null;
    const text = textarea ? String(textarea.value || "") : "";
    return {
      // A text-range card is anchored to a live Range, which a reload invalidates - restoring it
      // could point the annotation at different text, so only element cards come back.
      card:
        activeCardContext && activeCardContext.tag !== "text" && text.trim()
          ? { selector: String(activeCardContext.selector || ""), text: clipText(text, 4000) }
          : null,
      notes: notesState(),
      fields: lavishQuestionControls().map((entry) => ({
        key: entry.key,
        index: entry.index,
        question: entry.question,
        type: entry.type,
        value: String(entry.el.value === undefined || entry.el.value === null ? "" : entry.el.value).slice(0, 2000),
        checked: entry.type === "checkbox" || entry.type === "radio" ? Boolean(entry.el.checked) : null,
      })),
    };
  }

  function scheduleReviewStateReport() {
    if (reviewStateTimer) window.clearTimeout(reviewStateTimer);
    reviewStateTimer = window.setTimeout(() => {
      reviewStateTimer = 0;
      postArtifactMessage("lavish:reviewState", { state: collectReviewState() });
    }, 120);
  }

  function restoreReviewState(state) {
    if (!state || typeof state !== "object") return;
    restoreNotes(state.notes);
    const fields = Array.isArray(state.fields) ? state.fields : [];
    if (fields.length) {
      const entries = lavishQuestionControls();
      for (const field of fields) {
        const match =
          entries.find((entry) => entry.key === field.key) ||
          entries.find((entry) => entry.question === field.question && entry.index === field.index);
        if (!match) continue;
        // No synthetic change/input events: the artifact's own handlers queue prompts, and
        // replaying them would silently re-queue answers the user already sent.
        if (field.checked === null) match.el.value = String(field.value ?? "");
        else match.el.checked = Boolean(field.checked);
      }
    }
    const card = state.card;
    if (!card || !card.selector || !String(card.text || "").trim()) return;
    const target = safeQuerySelector(card.selector);
    if (!target) {
      // The load event says the document parsed, not that it finished rendering: a section this
      // page builds in script, or a Mermaid diagram, arrives later. Ask again once it has had
      // time to appear, and restore the card if it did. Only then is the anchor's absence an
      // answer worth reporting - the chrome cannot see into this document, and a draft it is
      // never told about is retried against every later load.
      cancelPendingDraftRestore();
      draftRestoreTimer = window.setTimeout(() => {
        draftRestoreTimer = 0;
        // The user may have opened a card of their own inside the settle window, and
        // `showAnnotationCard` closes whatever is open before it draws. Restoring over live
        // typing destroys text nothing has carried to the chrome yet, so a card on screen ends
        // this attempt: the draft is still stored, and the next load tries again.
        if (activeCardContext) return;
        const late = safeQuerySelector(card.selector);
        if (late) {
          showAnnotationCard(late, { restoreText: String(card.text) });
          return;
        }
        postArtifactMessage("lavish:reviewDraftUnrestorable", { selector: String(card.selector) });
      }, REVIEW_DRAFT_ANCHOR_SETTLE_MS);
      return;
    }
    showAnnotationCard(target, { restoreText: String(card.text) });
  }

  document.addEventListener("change", (event) => {
    const el = event.target;
    if (el instanceof Element && el.closest("[data-lavish-question]")) scheduleReviewStateReport();
  });
  document.addEventListener("input", (event) => {
    const el = event.target;
    if (el instanceof Element && el.closest("[data-lavish-question]")) scheduleReviewStateReport();
  });

  // The chrome's light or dark choice, so the annotation card matches the editor around it rather
  // than the artifact page or the OS. Null until the chrome says, which leaves light-dark() on the OS.
  let chromeTheme = null;
  // The editor's theme preset accent as a light-dark() pair, or "" for Lavish's own rose.
  let chromeAccent = "";
  let shadowHost = null;
  let queueAllHost = null;
  // Reviewer notes: one per question key, and one for the whole page (see Queue all below).
  let pageNote = "";
  const questionNotes = new Map();
  // Note boxes, keyed by the question element: two questions may share an ID.
  const noteHosts = new Map();

  let pageAccentStyle = null;
  function applyPageAccent(color) {
    if (!color) {
      if (pageAccentStyle) pageAccentStyle.textContent = "";
      return;
    }
    if (!pageAccentStyle) {
      pageAccentStyle = document.createElement("style");
      pageAccentStyle.setAttribute("data-lavish-ui", "accent");
      (document.head || document.documentElement).appendChild(pageAccentStyle);
    }
    // :root:root outranks the annotation-mode style, whichever was inserted last.
    pageAccentStyle.textContent = ":root:root{--lavish-accent:" + color + "}";
  }

  // A page on data-theme="lavish-auto" (the `lavish design --template` page) follows the
  // editor: its light or dark mode, and the preset's DaisyUI colors when one is picked. Any other
  // page is left alone. Opened on its own, the same page follows the OS.
  let autoThemeStyle = null;
  function applyAutoTheme(colors, color) {
    if (document.documentElement.getAttribute("data-theme") !== "lavish-auto") return;
    const declarations = [];
    if (chromeTheme) declarations.push("color-scheme:" + chromeTheme);
    if (colors && typeof colors === "object") {
      for (const [name, pair] of Object.entries(colors)) {
        if (!/^--color-[a-z0-9-]+$/.test(name) || !Array.isArray(pair)) continue;
        const light = color(pair[0]);
        const dark = color(pair[1]);
        if (light && dark) declarations.push(name + ":light-dark(" + light + "," + dark + ")");
      }
    }
    if (!autoThemeStyle) {
      if (!declarations.length) return;
      autoThemeStyle = document.createElement("style");
      autoThemeStyle.setAttribute("data-lavish-ui", "auto-theme");
      (document.head || document.documentElement).appendChild(autoThemeStyle);
    }
    // :root[...] outranks the inline theme's [data-theme="lavish-auto"] wherever it sits.
    autoThemeStyle.textContent = declarations.length
      ? ':root[data-theme="lavish-auto"]{' + declarations.join(";") + "}"
      : "";
  }

  // The annotation card, the Queue all bar and the note boxes follow the editor's theme and
  // accent. A host only loses a property it was given, so a host that never got one is untouched.
  const hostThemeState = new WeakMap();
  function applyHostTheme(host) {
    if (!host) return;
    const state = hostThemeState.get(host) || { themed: false, accented: false };
    if (chromeAccent) {
      host.style.setProperty("--primary", chromeAccent);
      host.style.setProperty("--primary-hover", chromeAccent);
      state.accented = true;
    } else if (state.accented) {
      host.style.removeProperty("--primary");
      host.style.removeProperty("--primary-hover");
      state.accented = false;
    }
    if (chromeTheme) {
      host.setAttribute("data-theme", chromeTheme);
      state.themed = true;
    } else if (state.themed) {
      host.removeAttribute("data-theme");
      state.themed = false;
    }
    hostThemeState.set(host, state);
  }
  function applyChromeTheme() {
    for (const host of [shadowHost, queueAllHost, ...noteHosts.values()]) applyHostTheme(host);
  }

  function ensureShadow() {
    if (shadow) return shadow;

    const host = document.createElement("div");
    host.className = "lavish-annotation-root";
    host.setAttribute("data-lavish-ui", "annotation-root");
    document.documentElement.appendChild(host);
    shadowHost = host;
    applyChromeTheme();

    shadow = host.attachShadow({ mode: "open" });
    // Keep the artifact's own key handlers from seeing, and cancelling, typing in Lavish controls.
    for (const type of ["keydown", "keypress", "keyup"]) {
      shadow.addEventListener(type, (event) => event.stopPropagation());
    }
    const style = document.createElement("style");
    style.textContent = `:host{all:initial;position:fixed;z-index:2147483647;left:0;top:0;color-scheme:light dark;--background:light-dark(oklch(1 0 0),oklch(0.145 0.008 326));--card:light-dark(oklch(1 0 0),oklch(0.212 0.019 322.12));--secondary:light-dark(oklch(0.967 0.001 286.375),oklch(0.274 0.006 286.033));--muted:light-dark(oklch(0.96 0.003 325.6),oklch(0.263 0.024 320.12));--muted-foreground:light-dark(oklch(0.542 0.034 322.5),oklch(0.711 0.019 323.02));--foreground:light-dark(oklch(0.145 0.008 326),oklch(0.985 0 0));--primary:light-dark(oklch(0.514 0.222 16.935),oklch(0.455 0.188 13.697));--primary-hover:light-dark(oklch(0.455 0.188 13.697),oklch(0.514 0.222 16.935));--primary-foreground:oklch(0.969 0.015 12.422);--border-color:light-dark(oklch(0.922 0.005 325.62),oklch(1 0 0 / 10%));--destructive:light-dark(oklch(0.577 0.245 27.325),oklch(0.704 0.191 22.216));--bg:var(--background);--bg-panel:var(--card);--bg-elevated:var(--secondary);--fg:var(--foreground);--fg-faint:var(--muted-foreground);--border:var(--border-color);--accent:var(--primary);--accent-hover:var(--primary-hover);--accent-ink:var(--primary-foreground);--font-sans:"Inter Variable",Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;--font-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;--radius-md:0;--radius-xl:0;--shadow-floating:0 20px 70px rgba(0,0,0,.35);font-family:var(--font-sans)}:host([data-theme="light"]){color-scheme:light}:host([data-theme="dark"]){color-scheme:dark}*{box-sizing:border-box}:focus-visible{outline:2px solid var(--accent);outline-offset:2px}.lavish-text-highlight{position:fixed;pointer-events:none;background:oklch(0.586 0.253 17.585 / .16);border-radius:0;box-shadow:0 0 0 1px oklch(0.586 0.253 17.585 / .45)}.lavish-annotation-card{position:fixed;width:min(320px,calc(100vw - 24px));padding:12px;border-radius:var(--radius-xl);background:var(--bg-panel);color:var(--fg);border:1px solid var(--accent);box-shadow:var(--shadow-floating);font:14px/1.4 var(--font-sans)}.lavish-heading{font-weight:700;margin-bottom:6px}.lavish-annotation-card textarea{width:100%;min-height:86px;resize:vertical;border-radius:var(--radius-md);border:1px solid var(--border);background:var(--bg);color:var(--fg);padding:9px;font:inherit;font-family:var(--font-sans)}.lavish-annotation-card textarea::placeholder{color:var(--fg-faint)}.lavish-annotation-card .lavish-hint{margin-top:6px;font-size:11px;color:var(--fg-faint)}.lavish-annotation-card .lavish-hint-alert{color:var(--destructive);font-weight:700}.lavish-annotation-card .lavish-row{display:flex;gap:8px;justify-content:flex-end;margin-top:8px}.lavish-annotation-card button{border:0;border-radius:var(--radius-md);padding:8px 10px;font-family:var(--font-sans);font-size:13px;font-weight:700;cursor:pointer}.lavish-annotation-card button:active{opacity:.85}.lavish-annotation-card .lavish-send{background:var(--accent);color:var(--accent-ink)}.lavish-annotation-card .lavish-send:hover{background:var(--accent-hover)}.lavish-annotation-card .lavish-cancel,.lavish-annotation-card .lavish-mark{background:var(--muted);color:var(--fg)}.lavish-annotation-card .lavish-mark:hover{background:var(--secondary)}.lavish-annotation-card.is-dropping{outline:2px dashed var(--accent);outline-offset:3px}.lavish-attachments{display:flex;flex-direction:column;gap:6px;margin-top:8px;max-height:176px;overflow-y:auto}.lavish-attachment-chip{display:flex;align-items:center;gap:8px;padding:6px;border-radius:var(--radius-md);background:var(--bg);border:1px solid var(--border)}.lavish-attachment-chip.is-error{border-color:var(--destructive)}.lavish-attachment-thumb{width:32px;height:32px;border-radius:0;object-fit:cover;background:var(--muted);flex:0 0 auto}.lavish-attachment-thumb-empty{display:inline-block}.lavish-attachment-body{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1 1 auto}.lavish-attachment-name{font-size:12px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.lavish-attachment-status{font-size:11px;color:var(--fg-faint)}.lavish-attachment-status-error{color:var(--destructive)}.lavish-attachment-retry{flex:0 0 auto;padding:4px 8px;font-size:11px;font-weight:700;border-radius:0;background:var(--muted);color:var(--fg);cursor:pointer;border:0}.lavish-attachment-remove{flex:0 0 auto;display:flex;align-items:center;justify-content:center;width:22px;height:22px;padding:0!important;border-radius:0;background:transparent;color:var(--muted-foreground);cursor:pointer;border:0}.lavish-attachment-remove:hover{background:var(--muted);color:var(--foreground)}.lavish-attach-row{margin-top:8px}.lavish-attach{display:inline-flex;align-items:center;gap:6px;padding:6px 9px!important;background:var(--muted)!important;color:var(--fg)!important;font-size:12px!important}.lavish-attach:hover{background:var(--secondary)!important}.lavish-reveal-marker{position:fixed;pointer-events:none;border:2px solid var(--accent);border-radius:0;box-shadow:0 0 0 4px oklch(0.586 0.253 17.585 / .2);animation:lavish-reveal-pulse 2.4s var(--ease,ease-out) forwards}@keyframes lavish-reveal-pulse{0%{opacity:0}12%{opacity:1}70%{opacity:1}100%{opacity:0}}.lavish-pin{position:fixed;pointer-events:none;display:grid;place-items:center;min-width:18px;height:18px;padding:0 4px;background:var(--accent);color:var(--accent-ink);font:600 10px/18px var(--font-sans);box-shadow:0 1px 2px rgba(0,0,0,.25)}.lavish-pin-hot{position:fixed;pointer-events:none;border:2px solid var(--accent)}.lavish-outline{position:fixed;pointer-events:none;border:1px dashed var(--accent)}.lavish-outline-tag{position:absolute;top:-15px;right:-1px;padding:0 4px;background:var(--accent);color:var(--accent-ink);font:600 10px/14px var(--font-sans);white-space:nowrap}.lavish-zoom-btn{position:fixed;display:grid;place-items:center;width:32px;height:32px;padding:0;border:0;background:color-mix(in oklch,var(--fg) 70%,transparent);color:var(--bg);cursor:zoom-in;opacity:0;transition:opacity .15s ease-out}.lavish-zoom-btn.is-shown,.lavish-zoom-btn:focus-visible{opacity:1}.lavish-zoom-btn:hover{background:var(--fg)}.lavish-queued-check{position:fixed;pointer-events:none;display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 8px 0 6px;background:var(--bg-panel);border:1px solid var(--border);color:var(--accent);font:600 12px/1 var(--font-sans);box-shadow:0 1px 2px rgba(0,0,0,.12);animation:lavish-check-in .55s cubic-bezier(.2,.6,.2,1) both}.lavish-queued-check span{color:var(--fg)}.lavish-queued-check svg{overflow:visible;animation:lavish-check-turn .55s cubic-bezier(.34,1.56,.64,1) both}.lavish-queued-check path{stroke-dasharray:22;stroke-dashoffset:22;animation:lavish-check-draw .35s cubic-bezier(.65,0,.35,1) 80ms forwards}.lavish-queued-check.is-leaving{opacity:0;transition:opacity .3s ease-out}@keyframes lavish-check-in{from{opacity:0;filter:blur(6px);translate:0 8px}to{opacity:1;filter:blur(0);translate:0 0}}@keyframes lavish-check-turn{from{rotate:80deg}to{rotate:0deg}}@keyframes lavish-check-draw{to{stroke-dashoffset:0}}.lavish-tooltip{position:fixed;z-index:1;width:max-content;max-width:min(320px,calc(100vw - 12px));padding:6px 12px;border-radius:var(--radius-md);background:var(--fg);color:var(--bg);font:400 12px/1.35 var(--font-sans);text-wrap:balance;pointer-events:none}.lavish-tooltip[hidden]{display:none}.lavish-tooltip.is-open{animation:lavish-tooltip-in .15s cubic-bezier(.2,.6,.2,1) both}.lavish-tooltip[data-side="top"]{--lavish-tooltip-from:8px}.lavish-tooltip[data-side="bottom"]{--lavish-tooltip-from:-8px}@keyframes lavish-tooltip-in{from{opacity:0;transform:translateY(var(--lavish-tooltip-from,0)) scale(.95)}}@media (prefers-reduced-motion:reduce){.lavish-tooltip.is-open{animation:none}.lavish-zoom-btn{transition:none}.lavish-queued-check,.lavish-queued-check svg,.lavish-queued-check path{animation:none;stroke-dashoffset:0}.lavish-queued-check.is-leaving{transition:none}}`;
    shadow.appendChild(style);
    installShadowTooltips(shadow);
    return shadow;
  }

  // The editor's shadcn/ui tooltip, without the arrow, for Lavish's own controls in the artifact
  // (the card's buttons, the zoom button) instead of the browser's native title tooltip (#3267).
  function installShadowTooltips(root) {
    const tip = document.createElement("div");
    tip.className = "lavish-tooltip";
    tip.setAttribute("role", "tooltip");
    tip.hidden = true;
    root.appendChild(tip);
    let anchor = null;
    const hide = () => {
      anchor = null;
      tip.hidden = true;
      tip.classList.remove("is-open");
    };
    const show = (el) => {
      const title = el.getAttribute("title");
      if (title) {
        el.removeAttribute("title");
        el.setAttribute("data-tooltip", title);
        const named = el.getAttribute("aria-label") || String(el.textContent || "").trim();
        if (!named) el.setAttribute("aria-label", title);
        else if (named !== title && !el.getAttribute("aria-description")) el.setAttribute("aria-description", title);
      }
      const text = el.getAttribute("data-tooltip") || "";
      if (!text) return hide();
      anchor = el;
      tip.textContent = text;
      tip.hidden = false;
      const rect = el.getBoundingClientRect();
      const above = rect.top - tip.offsetHeight - 4 >= 6;
      const left = Math.min(
        Math.max(6, rect.left + rect.width / 2 - tip.offsetWidth / 2),
        window.innerWidth - tip.offsetWidth - 6,
      );
      tip.style.left = Math.round(left) + "px";
      tip.style.top = Math.round(above ? rect.top - tip.offsetHeight - 4 : rect.bottom + 4) + "px";
      tip.dataset.side = above ? "top" : "bottom";
      tip.classList.remove("is-open");
      void tip.offsetWidth;
      tip.classList.add("is-open");
    };
    const targetOf = (node) =>
      node && typeof node.closest === "function" ? node.closest("[title],[data-tooltip]") : null;
    root.addEventListener("pointerover", (event) => {
      if (event.pointerType === "touch") return;
      const el = targetOf(event.target);
      if (el === anchor) return;
      if (el) show(el);
      else hide();
    });
    root.addEventListener("pointerout", (event) => {
      if (anchor && targetOf(event.relatedTarget) !== anchor) hide();
    });
    root.addEventListener("pointerdown", hide, true);
    window.addEventListener("scroll", hide, true);
  }

  function closeCard() {
    const hadCard = activeCardContext !== null;
    activeCardContext = null;
    if (activeAttachments) {
      activeAttachments.destroy();
      activeAttachments = null;
    }
    if (shadow) {
      for (const el of [...shadow.querySelectorAll(".lavish-annotation-card")]) el.remove();
    }
    clearHighlight(hovered);
    clearHighlight(selected);
    hovered = null;
    clearTextHighlight();
    selected = null;
    // Only a card that was open has state to retire. Reporting `card: null` with nothing open
    // (a page declaring data-lavish-annotate="off" closes at boot) would overwrite a stored
    // draft the chrome has not replayed yet, because that replay waits for the frame's load event.
    if (hadCard) scheduleReviewStateReport();
  }

  // Apple platforms use Cmd where others use Ctrl, both for shortcut hints and link-follow clicks.
  function isApplePlatform() {
    return /Mac|iP(hone|ad|od)/.test(navigator.platform);
  }

  function showAnnotationCard(target, options = {}) {
    cancelPendingDraftRestore();
    const root = ensureShadow();
    closeCard();

    const c = options.context || context(target, { table: true });
    activeCardContext = c;
    let anchor = target;
    if (options.range) {
      highlightTextRange(options.range);
    } else {
      anchor = annotationTargetEl(target);
      selected = anchor;
      highlightElement(selected);
    }

    const rect = options.range ? options.range.getBoundingClientRect() : anchor.getBoundingClientRect();
    const card = document.createElement("div");
    card.className = "lavish-annotation-card";
    const nodeLabel = c.tag === "mermaid-node" ? c.target?.label || c.text || "" : "";
    const isTableCell = c.target?.type === "table-cell";
    // The annotation targets the element that was clicked, which inside a table cell is often a
    // nested badge or code span. Say "cell" only when the cell itself was clicked; otherwise name
    // the clicked element and place it at the cell's coordinates. An unlabelled table names
    // nothing, so it falls back to the plain element heading rather than a dangling "cell: ".
    const isCellItself = isTableCell && (c.tag === "td" || c.tag === "th");
    const tableLabel = isTableCell ? [c.target?.rowLabel, c.target?.columnLabel].filter(Boolean).join(" → ") : "";
    const heading =
      c.tag === "text"
        ? "Annotate text"
        : tableLabel
          ? isCellItself
            ? "Annotate cell: " + escapeAnnotationText(tableLabel)
            : "Annotate &lt;" + c.tag + "&gt; in " + escapeAnnotationText(tableLabel)
          : c.tag === "mermaid-node"
            ? "Annotate node" + (nodeLabel ? ": " + escapeAnnotationText(nodeLabel) : "")
            : "Annotate &lt;" + c.tag + "&gt;";
    const placeholder =
      c.tag === "text"
        ? "Tell the agent what to change about this text..."
        : isCellItself
          ? "Tell the agent what to change about this table cell..."
          : c.tag === "mermaid-node"
            ? "Tell the agent what to change about this diagram node..."
            : "Tell the agent what to change about this element...";
    const sendNowHint = isApplePlatform() ? "⌘" : "Ctrl";
    card.innerHTML =
      '<div class="lavish-heading">' +
      heading +
      '</div><textarea placeholder="' +
      placeholder +
      '"></textarea><div class="lavish-attachments" data-attachments hidden></div>' +
      '<div class="lavish-attach-row"><button class="lavish-attach" type="button">' +
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>' +
      "<span>Attach image</span></button>" +
      '<input class="lavish-attach-input" type="file" accept="' +
      ATTACHMENT_IMAGE_TYPES.accept +
      '" multiple hidden></div>' +
      '<div class="lavish-hint">Enter to queue &middot; ' +
      sendNowHint +
      "+Enter to send &middot; paste or drop an image" +
      '</div><div class="lavish-row"><button class="lavish-cancel" type="button">Cancel</button><button class="lavish-mark" type="button" title="Keep this as a numbered chip in the message box">Add to message</button><button class="lavish-send" type="button">Queue</button></div>';
    root.appendChild(card);

    // Clamp the card fully inside the viewport. Called again whenever its height
    // changes (attachment chip rows are added/removed) so a grown card never pushes
    // its Queue/Cancel buttons off the bottom of the frame (W3). The anchor `rect` is
    // captured once; only the card's own measured size varies between calls.
    function positionCard() {
      const left = Math.min(Math.max(12, rect.left), window.innerWidth - card.offsetWidth - 12);
      const top = Math.min(Math.max(12, rect.bottom + 8), window.innerHeight - card.offsetHeight - 12);
      card.style.left = left + "px";
      card.style.top = top + "px";
    }
    positionCard();

    const textarea = /** @type {HTMLTextAreaElement | null} */ (card.querySelector("textarea"));
    const cancelButton = /** @type {HTMLButtonElement | null} */ (card.querySelector(".lavish-cancel"));
    const sendButton = /** @type {HTMLButtonElement | null} */ (card.querySelector(".lavish-send"));
    const markButton = /** @type {HTMLButtonElement | null} */ (card.querySelector(".lavish-mark"));
    const attachmentsList = /** @type {HTMLDivElement | null} */ (card.querySelector("[data-attachments]"));
    const attachButton = /** @type {HTMLButtonElement | null} */ (card.querySelector(".lavish-attach"));
    const attachInput = /** @type {HTMLInputElement | null} */ (card.querySelector(".lavish-attach-input"));
    const attachNotice = /** @type {HTMLDivElement | null} */ (card.querySelector(".lavish-hint"));
    if (!textarea || !cancelButton || !sendButton || !markButton || !attachmentsList || !attachButton || !attachInput)
      return;

    // The card has one notice line, shared by the neutral keyboard hint and by
    // attachment problems (the count cap, a stalled upload, a failed one). A rejected
    // drop is an error, so it must not inherit the hint's passive gray - it renders in
    // the error color until cleared, and clearing restores the hint rather than
    // leaving stale red text behind.
    const defaultHintHtml = attachNotice ? attachNotice.innerHTML : "";
    const notify = (message) => {
      if (!attachNotice) return;
      if (message) {
        attachNotice.textContent = message;
        attachNotice.classList.add("lavish-hint-alert");
      } else {
        attachNotice.innerHTML = defaultHintHtml;
        attachNotice.classList.remove("lavish-hint-alert");
      }
    };
    const attachments = makeAttachmentsController(attachmentsList, { notify, onLayout: positionCard });
    activeAttachments = attachments;

    attachButton.onclick = () => attachInput.click();
    attachInput.addEventListener("change", () => {
      attachments.addFiles(attachInput.files);
      attachInput.value = "";
    });
    textarea.addEventListener("paste", (event) => {
      const { images, keepTextPaste } = planClipboardPaste(event.clipboardData, ATTACHMENT_ACCEPTED_MIME);
      if (images.length && attachments.addFiles(images) && !keepTextPaste) event.preventDefault();
    });
    card.addEventListener("dragover", (event) => {
      // Accept ANY file drag so the drop lands on the card (and is preventable)
      // instead of the browser navigating to a dropped non-image.
      if (dataTransferHasFiles(event.dataTransfer)) {
        event.preventDefault();
        card.classList.add("is-dropping");
      }
    });
    card.addEventListener("dragleave", (event) => {
      if (event.target === card) card.classList.remove("is-dropping");
    });
    card.addEventListener("drop", (event) => {
      // Intercept every drop over the card so a dropped PDF/other file can never
      // navigate the frame away, then partial-accept: attach the images and raise
      // one UNSUPPORTED_TYPE chip per file that cannot be attached.
      event.preventDefault();
      card.classList.remove("is-dropping");
      const { images, unsupported } = partitionDroppedFiles(event.dataTransfer, ATTACHMENT_ACCEPTED_MIME);
      if (images.length) attachments.addFiles(images);
      if (unsupported.length) attachments.rejectUnsupportedBatch(unsupported);
      // Some drags expose no enumerable files or items (only a "Files" type hint),
      // so nothing can be partitioned; still tell the user the drop was refused.
      if (!images.length && !unsupported.length && dataTransferHasFiles(event.dataTransfer)) {
        attachments.rejectUnsupported("file");
      }
    });

    // Try to queue the card. Returns true only if a prompt was actually queued, so
    // the caller knows whether a follow-up "send now" should fire. Gates on any
    // still-uploading attachment (R2.4): queuing then would silently drop it, so we
    // keep the card open and tell the user to wait instead. Also gates on any errored
    // attachment (W2): collectReady drops errors and closeCard tears down the card, so
    // queuing would discard the failed image and its retry/remove UI - keep the card
    // open so the user can retry or explicitly remove it first.
    function tryQueue(asMark = false) {
      if (attachments.hasPending()) {
        attachments.setQueueBlocked(true);
        return false;
      }
      if (attachments.hasErrors()) {
        attachments.setQueueBlocked(true);
        return false;
      }
      attachments.setQueueBlocked(false);
      const prompt = textarea.value.trim();
      const readyAttachments = attachments.collectReady();
      // A mark needs no words: the message it joins says what to do with it.
      if (asMark) addMark(prompt, { ...c, attachments: readyAttachments });
      // Allow an image-only annotation (the element/target still identifies what it
      // refers to), but never queue an empty card.
      else if (prompt || readyAttachments.length) {
        queueCardPrompt(prompt, { ...c, queueKey: "", attachments: readyAttachments });
        rememberQueuedAnchor(c, target);
      }
      closeCard();
      return true;
    }

    cancelButton.onclick = closeCard;
    markButton.onclick = () => {
      tryQueue(true);
    };
    sendButton.onclick = () => {
      tryQueue();
    };
    textarea.addEventListener("keydown", (event) => {
      // WebKit fires compositionend before the IME-confirming keydown, leaving only keyCode 229 to mark it.
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        const sendNow = (event.ctrlKey || event.metaKey) && (!!textarea.value.trim() || attachments.hasReady());
        const queued = tryQueue();
        // postMessage delivery is ordered, so the queued prompt lands before the send.
        if (queued && sendNow) sendQueuedPrompts();
      } else if (event.key === "Escape" && !event.isComposing && event.keyCode !== 229) {
        // Close only when there is nothing to lose; excludes isComposing since mid-IME text isn't in textarea.value yet.
        if (textarea.value.trim() || attachments.hasPending() || attachments.hasErrors() || attachments.hasReady())
          return;
        event.preventDefault();
        closeCard();
      }
    });
    // Unsent annotation text is review context Lavish owns, so it is reported to the chrome and
    // replayed after a live reload.
    textarea.addEventListener("input", scheduleReviewStateReport);
    if (typeof options.restoreText === "string") {
      textarea.value = options.restoreText;
      // Re-report immediately so restored text survives a second reload too, rather than only
      // living until the next keystroke.
      scheduleReviewStateReport();
    }
    setTimeout(() => textarea.focus(), 0);
  }

  function dataTransferHasFiles(dataTransfer) {
    if (!dataTransfer) return false;
    if ((dataTransfer.files || []).length) return true;
    for (const item of dataTransfer.items || []) {
      if (item.kind === "file") return true;
    }
    return (dataTransfer.types || []).includes?.("Files");
  }

  // Asks the chrome to mirror the page's live title and/or icon onto the outer browser tab. The
  // chrome owns the validation (length cap, SVG data: icons only); a string sets the field, `null`
  // restores what the tab loaded with, and a field left out stays as it is.
  /** @param {{ title?: string | null, icon?: string | null }} [meta] */
  function setDocumentMeta(meta) {
    /** @type {{ title?: string | null, icon?: string | null }} */
    const payload = {};
    for (const field of /** @type {const} */ (["title", "icon"])) {
      const value = meta?.[field];
      if (typeof value === "string" || value === null) payload[field] = value;
    }
    postArtifactMessage("lavish:documentMeta", payload);
  }

  /** @type {Window & { lavish?: unknown }} */ (window).lavish = {
    queuePrompt,
    sendQueuedPrompts,
    endSession,
    getQueuedPrompts: () => [],
    setStatus: (message) => postArtifactMessage("lavish:status", { message: String(message) }),
    // One-click replies for the conversation composer ("Approve", "Show option B"). Calling it again
    // replaces the set; an empty list clears it. The chrome bounds, deduplicates, and escapes them.
    suggest: (items) =>
      postArtifactMessage("lavish:suggestions", {
        items: Array.isArray(items) ? items.filter((item) => typeof item === "string").slice(0, 20) : [],
      }),
    setDocumentMeta,
    snapshot,
    // Page apps: see src/page-apps.js and the input playbook.
    store: pageApps.api.store,
    ask: pageApps.api.ask,
    files: pageApps.api.files,
    download: pageApps.api.download,
  };

  window.addEventListener("message", (event) => {
    // The chrome is the only legitimate sender. This listener is on `window`, so
    // without the source check the artifact could post to itself and drive the SDK.
    if (event.source !== parent) return;
    const msg = event.data || {};
    if (pageApps.handleResult(msg)) return;
    if (msg.type === "lavish:setAnnotationMode") setAnnotationMode(msg.enabled);
    if (msg.type === "lavish:attachmentResult") {
      if (!isTrustedAttachmentResult(event, { parentWindow: parent, nonce: ATTACHMENT_NONCE })) return;
      activeAttachments?.handleResult(msg.localId, msg.ok, msg.id, msg.error);
    }
    if (msg.type === "lavish:requestSnapshot") {
      postArtifactMessage("lavish:snapshot", {
        snapshot: snapshot(),
        snapshot_request_id: typeof msg.snapshot_request_id === "string" ? msg.snapshot_request_id : "",
      });
    }
    if (msg.type === "lavish:restoreScroll") {
      window.scrollTo(Number(msg.x) || 0, Number(msg.y) || 0);
    }
    if (msg.type === "lavish:restoreReviewState") restoreReviewState(msg.state);
    if (msg.type === "lavish:copyResult" && typeof msg.id === "string") handleCopyResult(msg);
    if (msg.type === "lavish:revealElement") revealElement(msg.selector);
    if (msg.type === "lavish:find") {
      const direction = msg.direction === 1 || msg.direction === -1 ? msg.direction : 0;
      runFind(typeof msg.query === "string" ? msg.query : "", direction);
    }
    if (msg.type === "lavish:zoomPicture" && Number.isSafeInteger(msg.index)) {
      const image = zoomPictureList()[msg.index];
      if (image) requestImageZoom(image, zoomPictureSource(image));
    }
    if (msg.type === "lavish:theme") {
      chromeTheme = msg.theme === "light" || msg.theme === "dark" ? msg.theme : null;
      // Only plain oklch() colors are taken, so the message can never inject other CSS.
      const color = (value) => (typeof value === "string" && /^oklch\([0-9. %/]+\)$/.test(value) ? value : "");
      const light = color(msg.accent?.light);
      const dark = color(msg.accent?.dark);
      chromeAccent = light && dark ? "light-dark(" + light + ", " + dark + ")" : "";
      applyChromeTheme();
      // The outline on the artifact's own elements lives in the artifact's document, whose color
      // scheme is its own, so it takes the one color for the editor's current side.
      applyPageAccent(light && dark ? (chromeTheme === "dark" ? dark : light) : "");
      applyAutoTheme(msg.colors, color);
      // A lavish-auto page changes background with the editor's mode: repaint its scrollbar track.
      queuePageScrollbarTrack();
    }
    if (msg.type === "lavish:queuedAnchors") {
      queuedAnchorSelectors = new Set(Array.isArray(msg.selectors) ? msg.selectors.map(String) : []);
      notePins = (Array.isArray(msg.pins) ? msg.pins : [])
        .filter((pin) => pin && typeof pin.selector === "string" && Number.isSafeInteger(pin.number) && pin.number > 0)
        .map((pin) => ({ selector: pin.selector, number: pin.number }));
      renderOverlayMarks();
    }
    if (msg.type === "lavish:videoReturn" && maximizedVideo) {
      const video = maximizedVideo;
      maximizedVideo = null;
      const time = Number(msg.time);
      if (Number.isFinite(time) && time >= 0) video.currentTime = time;
      if (msg.paused === false && typeof video.play === "function") video.play().catch(() => {});
    }
    if (msg.type === "lavish:promptQueued" && typeof msg.ack === "string") {
      const origin = pendingQueuedAcks.get(msg.ack);
      pendingQueuedAcks.delete(msg.ack);
      if (origin) showQueuedCheck(origin);
    }
    if (msg.type === "lavish:hotPin") {
      hotPinSelector = typeof msg.selector === "string" ? msg.selector : "";
      renderOverlayMarks();
    }
    if (msg.type === "lavish:outlineRevision") {
      outlinedRevision = typeof msg.revision_id === "string" ? msg.revision_id : "";
      renderOverlayMarks();
    }
    if (msg.type === "lavish:annotateElement" && annotationMode) {
      const queued = queuedAnchorElements.get(msg.selector)?.deref();
      const target = queued && queued.isConnected !== false ? queued : safeQuerySelector(msg.selector);
      if (target) showAnnotationCard(target);
    }
  });

  // Bring a warning's element into view and flash it. The marker is Lavish UI, so it is excluded
  // from the layout audit and never becomes a finding of its own.
  let stopRevealTracking = () => {};
  function revealElement(selector) {
    const target = selector === "html" ? document.documentElement : safeQuerySelector(selector);
    if (!(target instanceof Element)) return;
    target.scrollIntoView({ block: "center", inline: "center", behavior: "smooth" });
    stopRevealTracking();
    const root = ensureShadow();
    for (const el of [...root.querySelectorAll(".lavish-reveal-marker")]) el.remove();
    const marker = document.createElement("div");
    marker.className = "lavish-reveal-marker";
    // The smooth scroll has only started when scrollIntoView returns, so the rect read now is the
    // pre-scroll one. Re-measure the target every frame while the marker lives, which keeps the
    // fixed marker on it as the smooth scroll settles, inside nested scroll containers, in
    // browsers without `scrollend`, and when the reviewer scrolls during the flash.
    const place = () => {
      const rect = target.getBoundingClientRect();
      marker.style.left = rect.left + "px";
      marker.style.top = rect.top + "px";
      marker.style.width = Math.max(rect.width, 4) + "px";
      marker.style.height = Math.max(rect.height, 4) + "px";
    };
    let tracking = true;
    const follow = () => {
      if (!tracking) return;
      place();
      window.requestAnimationFrame(follow);
    };
    const stop = () => {
      tracking = false;
    };
    stopRevealTracking = stop;
    place();
    root.appendChild(marker);
    window.requestAnimationFrame(follow);
    window.setTimeout(() => {
      stop();
      marker.remove();
    }, 2400);
  }

  function placeOverMark(mark, rect) {
    mark.style.left = rect.left + "px";
    mark.style.top = rect.top + "px";
    mark.style.width = rect.width + "px";
    mark.style.height = rect.height + "px";
  }

  // Redraws every pin and outline from scratch against the elements' current boxes. An element
  // that is gone, or has no box, simply gets no mark.
  function renderOverlayMarks() {
    if (!shadow && !notePins.length && !outlinedRevision && !hotPinSelector) return;
    const root = ensureShadow();
    for (const el of [...root.querySelectorAll(".lavish-pin, .lavish-pin-hot, .lavish-outline")]) el.remove();
    if (outlinedRevision) {
      let marks = [];
      try {
        marks = readArtifactRevisions(document).marks.filter((mark) => mark.revision_id === outlinedRevision);
      } catch {
        // A malformed registry draws no outline, the same way it shows no legend.
      }
      for (const mark of marks) {
        const target = safeQuerySelector(mark.selector);
        const rect = target instanceof Element ? target.getBoundingClientRect() : null;
        if (!rect || (rect.width <= 0 && rect.height <= 0)) continue;
        const outline = document.createElement("div");
        outline.className = "lavish-outline";
        placeOverMark(outline, {
          left: rect.left - 4,
          top: rect.top - 4,
          width: rect.width + 8,
          height: rect.height + 8,
        });
        const tag = document.createElement("span");
        tag.className = "lavish-outline-tag";
        tag.textContent = outlinedRevision;
        outline.appendChild(tag);
        root.appendChild(outline);
      }
    }
    // Two notes on one element sit side by side instead of stacking into one unreadable pin.
    const pinsAt = new Map();
    for (const pin of notePins) {
      const target = safeQuerySelector(pin.selector);
      const rect = target instanceof Element ? target.getBoundingClientRect() : null;
      if (!rect || (rect.width <= 0 && rect.height <= 0)) continue;
      const offset = pinsAt.get(pin.selector) || 0;
      pinsAt.set(pin.selector, offset + 1);
      const mark = document.createElement("div");
      mark.className = "lavish-pin";
      mark.textContent = String(pin.number);
      // In the gutter beside the block when there is room, so the pin never covers its first
      // words; otherwise on the block's top-left corner.
      const gutter = rect.left >= 26;
      mark.style.left = (gutter ? rect.left - 24 - offset * 22 : Math.max(2, rect.left - 9 + offset * 22)) + "px";
      mark.style.top = (gutter ? rect.top + 2 : Math.max(2, rect.top - 9)) + "px";
      root.appendChild(mark);
      if (pin.selector === hotPinSelector && offset === 0) {
        const hot = document.createElement("div");
        hot.className = "lavish-pin-hot";
        placeOverMark(hot, { left: rect.left - 3, top: rect.top - 3, width: rect.width + 6, height: rect.height + 6 });
        root.appendChild(hot);
      }
    }
    // A chip in a sent message names a block that no longer has a pin; it still lights up.
    if (hotPinSelector && !notePins.some((pin) => pin.selector === hotPinSelector)) {
      const target = safeQuerySelector(hotPinSelector);
      if (target instanceof Element) {
        const rect = target.getBoundingClientRect();
        const hot = document.createElement("div");
        hot.className = "lavish-pin-hot";
        placeOverMark(hot, { left: rect.left - 3, top: rect.top - 3, width: rect.width + 6, height: rect.height + 6 });
        root.appendChild(hot);
      }
    }
  }

  function scheduleOverlayMarks() {
    if (overlayFrame || (!notePins.length && !outlinedRevision && !hotPinSelector)) return;
    overlayFrame = window.requestAnimationFrame(() => {
      overlayFrame = 0;
      renderOverlayMarks();
    });
  }
  window.addEventListener("scroll", scheduleOverlayMarks, { passive: true, capture: true });
  window.addEventListener("resize", scheduleOverlayMarks, { passive: true });
  if (typeof ResizeObserver === "function") new ResizeObserver(scheduleOverlayMarks).observe(document.documentElement);

  // ---- Image zoom (#3230): the chrome opens a picture in its full-window preview. Explore mode
  // zooms on a plain click, as Kibo UI's Image Zoom does; in either mode a zoom button appears on
  // the picture's top-right corner on hover, so annotate mode keeps its click for annotating.
  // Diagrams keep their own pan and zoom, and a picture inside a link or control keeps its click.
  function zoomableImageFrom(el) {
    if (!(el instanceof Element) || isLavishUi(el) || isLavishAction(el)) return null;
    let image = el.closest("img, svg");
    if (!image) return null;
    if (image.tagName.toLowerCase() !== "img") {
      let outer = image.parentElement ? image.parentElement.closest("svg") : null;
      while (outer) {
        image = outer;
        outer = image.parentElement ? image.parentElement.closest("svg") : null;
      }
      if (image.closest(".mermaid") || isMermaidSvg(image)) return null;
    } else {
      const picture = /** @type {HTMLImageElement} */ (image);
      if (!picture.complete || !picture.naturalWidth) return null;
    }
    const rect = image.getBoundingClientRect();
    return rect.width >= 24 && rect.height >= 24 ? image : null;
  }

  function zoomImageSource(image) {
    if (image.tagName.toLowerCase() === "img") {
      const src = image.currentSrc || image.src || "";
      if (!src.startsWith("blob:")) return src;
      // The chrome cannot read this frame's blob: URLs, so hand over the pixels instead.
      try {
        const canvas = document.createElement("canvas");
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        canvas.getContext("2d").drawImage(image, 0, 0);
        return canvas.toDataURL("image/png");
      } catch {
        return "";
      }
    }
    const clone = /** @type {SVGSVGElement} */ (image.cloneNode(true));
    const rect = image.getBoundingClientRect();
    clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    for (const side of ["width", "height"]) {
      const value = clone.getAttribute(side) || "";
      if (!value || value.endsWith("%")) clone.setAttribute(side, String(Math.round(rect[side])));
    }
    try {
      bakeSvgStyles(image, clone);
      paintSvgBackdrop(image, clone, rect);
    } catch {
      // A diagram that cannot be read keeps the plain copy.
    }
    return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(new XMLSerializer().serializeToString(clone));
  }

  // A diagram in the viewer is an <img> of a copy, which has none of the page's CSS: colours from
  // classes, currentColor and theme variables fell back to black, so a dark page's diagram showed
  // as black boxes with no labels (#3776). Each element's computed paint and type are written onto
  // the copy instead. Inherited properties are written only where they differ from the parent's,
  // the others only where they differ from their default, to keep large diagrams small.
  const SVG_INHERITED = [
    "color",
    "fill",
    "fill-opacity",
    "fill-rule",
    "stroke",
    "stroke-width",
    "stroke-opacity",
    "stroke-dasharray",
    "stroke-dashoffset",
    "stroke-linecap",
    "stroke-linejoin",
    "stroke-miterlimit",
    "paint-order",
    "marker-start",
    "marker-mid",
    "marker-end",
    "font-family",
    "font-size",
    "font-weight",
    "font-style",
    "letter-spacing",
    "text-anchor",
    "dominant-baseline",
    "visibility",
  ];
  const SVG_OWN_DEFAULTS = {
    opacity: "1",
    "stop-color": "rgb(0, 0, 0)",
    "stop-opacity": "1",
    filter: "none",
    mask: "none",
    "clip-path": "none",
  };
  // A computed url() comes back absolute (the page's address plus #id); inside the copy it must
  // point at the copy's own #id.
  const localSvgUrl = (value) => String(value).replace(/url\(\s*["']?[^"')]*?(#[^"')]+)["']?\s*\)/g, "url($1)");
  function bakeSvgStyles(image, clone) {
    const originals = [image, ...image.querySelectorAll("*")];
    const copies = [clone, ...clone.querySelectorAll("*")];
    if (originals.length !== copies.length) return;
    const computed = new Map();
    originals.forEach((original, index) => {
      const copy = copies[index];
      if (!copy.style) return;
      const style = getComputedStyle(original);
      computed.set(original, style);
      const parent = index === 0 ? null : computed.get(original.parentElement);
      for (const name of SVG_INHERITED) {
        const value = style.getPropertyValue(name);
        if (value && (!parent || parent.getPropertyValue(name) !== value))
          copy.style.setProperty(name, localSvgUrl(value));
      }
      for (const [name, initial] of Object.entries(SVG_OWN_DEFAULTS)) {
        const value = style.getPropertyValue(name);
        if (value && value !== initial) copy.style.setProperty(name, localSvgUrl(value));
      }
      if (style.getPropertyValue("display") === "none") copy.style.setProperty("display", "none");
    });
  }

  // The background the diagram sits on in the page, behind the copy, so its contrast in the
  // viewer is the contrast the author chose rather than whatever the viewer's backdrop is.
  function paintSvgBackdrop(image, clone, rect) {
    let color = "";
    for (let node = image.parentElement; node && !color; node = node.parentElement) {
      color = opaqueColor(getComputedStyle(node).backgroundColor);
    }
    const box = image.viewBox?.baseVal;
    const backdrop = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    const [x, y, width, height] =
      box && box.width > 0 && box.height > 0 ? [box.x, box.y, box.width, box.height] : [0, 0, rect.width, rect.height];
    for (const [name, value] of Object.entries({ x, y, width, height })) backdrop.setAttribute(name, String(value));
    backdrop.setAttribute("fill", color || "rgb(255, 255, 255)");
    clone.insertBefore(backdrop, clone.firstChild);
  }

  function zoomImageAlt(image) {
    const title = image.querySelector ? image.querySelector(":scope > title") : null;
    return String(
      image.getAttribute("alt") ||
        image.getAttribute("aria-label") ||
        image.getAttribute("title") ||
        title?.textContent ||
        "",
    ).trim();
  }

  // The page's pictures in document order, for the viewer's previous and next (#3327): every
  // picture a click or the zoom button could open, an SVG counted once at its outermost element.
  function zoomPictureList() {
    return [...document.querySelectorAll("img, svg")].filter((el) => zoomableImageFrom(el) === el);
  }

  // What the viewer shows for a picture: the linked file when the picture links to one.
  function zoomPictureSource(image) {
    const link = image.closest ? image.closest("a[href]") : null;
    return (link && linkedPictureHref(link)) || zoomImageSource(image);
  }

  function requestImageZoom(image, src = zoomImageSource(image)) {
    if (!src) return;
    const rect = image.getBoundingClientRect();
    const onScreen =
      rect.bottom > 0 && rect.right > 0 && rect.top < window.innerHeight && rect.left < window.innerWidth;
    const pictures = zoomPictureList();
    postArtifactMessage("lavish:zoomImage", {
      src,
      alt: zoomImageAlt(image),
      // A picture stepped to off screen has nowhere to glide from or back to.
      rect: onScreen ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height } : null,
      index: pictures.indexOf(image),
      count: pictures.length,
    });
  }

  // ---- Maximized video (#3236): a hovered <video> gets the same corner button, which hands it to
  // the chrome's large player at the moment it is at. A stream the chrome cannot open (blob: or
  // MediaSource) goes to the browser's full screen here instead, which the frame's
  // allow="fullscreen" permits. The chrome sends the position back on close. ----
  let maximizedVideo = null;

  function maximizableVideoFrom(el) {
    if (!(el instanceof Element) || isLavishUi(el)) return null;
    const video = el.closest("video");
    if (!video) return null;
    const rect = video.getBoundingClientRect();
    return rect.width >= 80 && rect.height >= 45 ? video : null;
  }

  function requestVideoMaximize(video) {
    const source = video.querySelector ? video.querySelector("source[src]") : null;
    const src = video.currentSrc || video.src || (source ? source.src : "");
    if (!src || src.startsWith("blob:")) {
      if (typeof video.requestFullscreen === "function") video.requestFullscreen().catch(() => {});
      return;
    }
    const rect = video.getBoundingClientRect();
    maximizedVideo = video;
    postArtifactMessage("lavish:maximizeVideo", {
      src,
      poster: video.poster || "",
      alt: String(video.getAttribute("aria-label") || video.getAttribute("title") || "").trim(),
      time: Number(video.currentTime) || 0,
      paused: video.paused !== false,
      muted: video.muted === true,
      loop: video.loop === true,
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
    });
    // One player at a time: the inline one waits while the large one plays.
    if (typeof video.pause === "function") video.pause();
  }

  let zoomButton = null;
  let zoomButtonImage = null;
  let zoomButtonKind = "image";
  let zoomButtonHideTimer = 0;
  function showZoomButton(image) {
    const root = ensureShadow();
    if (!zoomButton) {
      zoomButton = document.createElement("button");
      zoomButton.type = "button";
      zoomButton.className = "lavish-zoom-btn";
      zoomButton.setAttribute("aria-label", "Zoom image");
      zoomButton.title = "Zoom image";
      zoomButton.innerHTML =
        '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/><path d="M11 8v6"/><path d="M8 11h6"/></svg>';
      zoomButton.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!zoomButtonImage) return;
        if (zoomButtonKind === "video") requestVideoMaximize(zoomButtonImage);
        else requestImageZoom(zoomButtonImage, zoomPictureSource(zoomButtonImage));
      });
      zoomButton.addEventListener("mouseenter", () => window.clearTimeout(zoomButtonHideTimer));
      zoomButton.addEventListener("mouseleave", () => scheduleZoomButtonHide());
    }
    if (!zoomButton.isConnected) root.appendChild(zoomButton);
    window.clearTimeout(zoomButtonHideTimer);
    const kind = image.tagName.toLowerCase() === "video" ? "video" : "image";
    if (kind !== zoomButtonKind || !zoomButton.firstChild) {
      zoomButtonKind = kind;
      const label = kind === "video" ? "Maximize video" : "Zoom image";
      zoomButton.setAttribute("aria-label", label);
      zoomButton.title = label;
      zoomButton.innerHTML =
        '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        (kind === "video"
          ? '<path d="M15 3h6v6"/><path d="m21 3-7 7"/><path d="m3 21 7-7"/><path d="M9 21H3v-6"/>'
          : '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/><path d="M11 8v6"/><path d="M8 11h6"/>') +
        "</svg>";
    }
    zoomButtonImage = image;
    const rect = image.getBoundingClientRect();
    zoomButton.style.left = Math.max(4, rect.right - 40) + "px";
    zoomButton.style.top = Math.max(4, rect.top + 8) + "px";
    zoomButton.classList.add("is-shown");
  }
  function scheduleZoomButtonHide() {
    window.clearTimeout(zoomButtonHideTimer);
    zoomButtonHideTimer = window.setTimeout(() => {
      if (zoomButton) zoomButton.classList.remove("is-shown");
      zoomButtonImage = null;
    }, 200);
  }
  document.addEventListener(
    "mouseover",
    (event) => {
      const target = /** @type {Element} */ (event.target);
      const image = zoomableImageFrom(target) || maximizableVideoFrom(target);
      if (image) showZoomButton(image);
      else if (zoomButtonImage && !isLavishUi(event.target)) scheduleZoomButtonHide();
    },
    true,
  );
  window.addEventListener("scroll", () => zoomButtonImage && scheduleZoomButtonHide(), {
    passive: true,
    capture: true,
  });

  // Capture phase so the mode hotkey fires no matter where focus is inside the artifact -
  // including a checkbox, button, link, or the annotation-card textarea - without disturbing
  // normal typing. This SDK doesn't own the mode state; it asks the chrome to toggle the same
  // state the on-screen switch drives, via the same postMessage protocol as setAnnotationMode.
  document.addEventListener(
    "keydown",
    (event) => {
      if (!isModeToggleHotkeyEvent(event)) return;
      event.preventDefault();
      postArtifactMessage("lavish:toggleAnnotationMode");
    },
    true,
  );
  // The command palette hotkey, on the same terms as the mode hotkey: the chrome owns the palette.
  document.addEventListener(
    "keydown",
    (event) => {
      if (!isCommandPaletteHotkeyEvent(event)) return;
      event.preventDefault();
      postArtifactMessage("lavish:toggleCommandPalette");
    },
    true,
  );

  // ---- Find in the page (#3789). The editor owns the find bar; Ctrl+F pressed in the page opens it
  // there. A search reads the page's visible text, marks every match with the CSS Custom Highlight
  // API, which changes nothing in the page's DOM, gives the current match a stronger colour, scrolls
  // it into view and reports "n of m" back. Without that API the current match is selected instead.
  document.addEventListener(
    "keydown",
    (event) => {
      if (!isFindHotkeyEvent(event)) return;
      event.preventDefault();
      postArtifactMessage("lavish:openFind");
    },
    true,
  );

  const FIND_LIMIT = 1000;
  /** @type {{ query: string, ranges: Range[], index: number }} */
  let findState = { query: "", ranges: [], index: -1 };
  let findStyle = null;

  function visibleTextNodes() {
    if (!document.body) return [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent || !node.nodeValue) return NodeFilter.FILTER_REJECT;
        if (parent.closest("script, style, noscript, template, textarea, [data-lavish-ui]")) {
          return NodeFilter.FILTER_REJECT;
        }
        if (typeof parent.checkVisibility === "function" && !parent.checkVisibility({ visibilityProperty: true })) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const nodes = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node);
    return nodes;
  }

  // Every match as a Range; matches may span inline elements (<b>foo</b>bar), since the visible text
  // is searched as one string.
  function findRanges(query) {
    const nodes = visibleTextNodes();
    const starts = [];
    let length = 0;
    for (const node of nodes) {
      starts.push(length);
      length += node.nodeValue.length;
    }
    const text = nodes.map((node) => node.nodeValue).join("");
    return findTextMatches(text, query, FIND_LIMIT).map(([start, end]) => {
      const first = findTextNodeIndex(starts, start);
      const last = findTextNodeIndex(starts, end - 1);
      const range = document.createRange();
      range.setStart(nodes[first], start - starts[first]);
      range.setEnd(nodes[last], end - starts[last]);
      return range;
    });
  }

  function paintFind() {
    const current = findState.ranges[findState.index] || null;
    const registry = typeof CSS !== "undefined" ? CSS.highlights : null;
    if (!registry || typeof Highlight !== "function") {
      const selection = window.getSelection?.();
      selection?.removeAllRanges();
      if (current) selection?.addRange(current.cloneRange());
      return;
    }
    if (!findState.ranges.length) {
      registry.delete("lavish-find");
      registry.delete("lavish-find-current");
      return;
    }
    if (!findStyle) {
      findStyle = document.createElement("style");
      findStyle.setAttribute("data-lavish-ui", "find");
      findStyle.textContent =
        "::highlight(lavish-find){background-color:rgb(255 213 0 / 45%);color:inherit}" +
        "::highlight(lavish-find-current){background-color:rgb(255 150 0);color:rgb(0 0 0)}";
      (document.head || document.documentElement).appendChild(findStyle);
    }
    registry.set("lavish-find", new Highlight(...findState.ranges.filter((range) => range !== current)));
    registry.set("lavish-find-current", new Highlight(current));
  }

  function revealFindMatch(range) {
    range.startContainer.parentElement?.scrollIntoView({ block: "center", inline: "nearest" });
    // A long paragraph can be taller than the window: bring the match itself to the middle.
    const rect = range.getBoundingClientRect();
    if (rect.top < 0 || rect.bottom > window.innerHeight) {
      window.scrollBy(0, rect.top - window.innerHeight / 2);
    }
  }

  /** @param {string} query @param {number} direction 0 to search afresh, 1 next, -1 previous */
  function runFind(query, direction) {
    const text = String(query || "").slice(0, 200);
    if (!text.trim()) {
      findState = { query: "", ranges: [], index: -1 };
    } else if (direction === 0 || text !== findState.query) {
      const ranges = findRanges(text);
      // A new search starts at the first match on screen or below it, not back at the top.
      const onward = ranges.findIndex((range) => range.getBoundingClientRect().bottom >= 0);
      findState = { query: text, ranges, index: ranges.length ? Math.max(0, onward) : -1 };
    } else if (findState.ranges.length) {
      const count = findState.ranges.length;
      findState.index = (findState.index + direction + count) % count;
    }
    paintFind();
    const current = findState.ranges[findState.index];
    if (current) revealFindMatch(current);
    postArtifactMessage("lavish:findResult", {
      query: findState.query,
      count: findState.ranges.length,
      index: findState.index,
      capped: findState.ranges.length >= FIND_LIMIT,
    });
  }

  // Report scroll position to the chrome so it can be restored across hot reloads.
  // The iframe is sandboxed without same-origin, so the chrome can't read scrollY directly.
  let scrollFrame = 0;
  window.addEventListener(
    "scroll",
    () => {
      if (scrollFrame) return;
      scrollFrame = window.requestAnimationFrame(() => {
        scrollFrame = 0;
        postArtifactMessage("lavish:scroll", { x: window.scrollX, y: window.scrollY });
      });
    },
    { passive: true },
  );

  document.addEventListener(
    "mouseover",
    (event) => {
      if (
        !annotationMode ||
        isLavishUi(event.target) ||
        isLavishAction(event.target) ||
        isInteractiveControl(event.target)
      )
        return;
      const target = annotationTargetEl(event.target);
      if (target === selected) return;
      if (hovered && hovered !== selected) clearHighlight(hovered);
      hovered = target;
      highlightElement(hovered);
    },
    true,
  );

  document.addEventListener(
    "mouseout",
    () => {
      if (hovered && hovered !== selected) {
        clearHighlight(hovered);
        hovered = null;
      }
    },
    true,
  );

  document.addEventListener(
    "mouseup",
    (event) => {
      if (
        !annotationMode ||
        isLavishUi(event.target) ||
        isLavishAction(event.target) ||
        isInteractiveControl(event.target)
      )
        return;

      const c = textSelectionContext(document.getSelection());
      if (!c) return;

      ignoreNextClick = true;
      showAnnotationCard(c.element, { context: c, range: c.range });
    },
    true,
  );

  document.addEventListener(
    "click",
    (event) => {
      if (
        !annotationMode ||
        isLavishUi(event.target) ||
        isLavishAction(event.target) ||
        isInteractiveControl(event.target)
      )
        return;
      // Cmd-click (macOS) or Ctrl-click (elsewhere) on a link follows it (the browser opens a new
      // tab) instead of annotating, so links stay usable without leaving annotate mode. Meta off
      // macOS is the Super/Windows key, not a follow gesture, so it annotates like a plain click.
      // Checked before the queued-note branch so the modifier always wins, and it clears a pending
      // text-selection swallow so the next plain click is not eaten.
      const followModifier = isApplePlatform() ? event.metaKey : event.ctrlKey;
      if (followModifier && /** @type {Element} */ (event.target)?.closest?.("a[href]")) {
        ignoreNextClick = false;
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (ignoreNextClick) {
        ignoreNextClick = false;
        return;
      }
      // The clicked element's own note, then its diagram node's, so any click inside a node finds
      // the node's note again. A table cell's note stays on the exact element clicked.
      const clicked = queuedAnchorSelectors.size ? context(event.target) : null;
      const selector = clicked ? queuedAnchorFor(event.target, clicked) : "";
      if (selector) {
        closeCard();
        postArtifactMessage("lavish:editQueuedAnchor", { selector });
        return;
      }
      showAnnotationCard(event.target);
    },
    true,
  );

  // A link that only points at a picture file - `<a href="shot.png"><img src="shot-small.png"></a>`, as
  // agents write for "see full size" - opens the viewer on the linked file instead of navigating the
  // frame or a new tab (#3326). A link to a page keeps its click.
  const PICTURE_LINK_PATH = /\.(?:png|jpe?g|gif|webp|avif|svg|bmp)$/i;
  function linkedPictureHref(anchor) {
    if (anchor.tagName !== "A" || anchor.hasAttribute("download")) return "";
    let url;
    try {
      url = new URL(anchor.href, document.baseURI);
    } catch {
      return "";
    }
    if (url.protocol === "data:") return /^data:image\//i.test(anchor.href) ? anchor.href : "";
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    return PICTURE_LINK_PATH.test(url.pathname) ? url.href : "";
  }

  // Explore-mode click-to-zoom, registered after the annotation click handler, which owns clicks
  // in annotate mode.
  document.addEventListener(
    "click",
    (event) => {
      if (annotationMode || event.defaultPrevented) return;
      const target = /** @type {Element} */ (event.target);
      if (!(target instanceof Element)) return;
      const interactive = target.closest("a[href], button, label, summary, [role='button'], [onclick]");
      if (interactive) {
        const href = linkedPictureHref(interactive);
        const image = href ? zoomableImageFrom(target) : null;
        if (!image || !interactive.contains(image)) return;
        event.preventDefault();
        requestImageZoom(image, href);
        return;
      }
      const image = zoomableImageFrom(target);
      if (!image) return;
      event.preventDefault();
      requestImageZoom(image);
    },
    true,
  );

  setAnnotationMode(annotationMode);
  // Report the page default once; subsequent mode changes belong to the chrome.
  postArtifactMessage("lavish:annotationMode", { enabled: initialAnnotationMode });
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", startLayoutAudit, { once: true });
  } else {
    startLayoutAudit();
  }

  // Mermaid renders asynchronously (and can re-render on theme/resize), so we
  // enhance on load, again shortly after, and whenever the DOM adds new SVGs.
  enhanceMermaid();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", enhanceMermaid, { once: true });
  }
  const mermaidObserver = new MutationObserver(() => scheduleMermaidEnhance());
  mermaidObserver.observe(document.documentElement, { childList: true, subtree: true });

  // Report the agent-declared revision registry so the chrome can offer its
  // legend. Read-only: the SDK never marks up the page for it, because a
  // highlight painted here would make the served artifact differ from the file
  // opened without Lavish. The message is sent even when the artifact declares
  // nothing, so a reload that removed the registry clears a stale legend.
  function reportArtifactRevisions() {
    let payload = { revisions: [], marks: [] };
    try {
      payload = readArtifactRevisions(document);
    } catch {
      // A malformed registry costs the reader a legend, never the review.
    }
    postArtifactMessage("lavish:revisions", payload);
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", reportArtifactRevisions, { once: true });
  } else {
    reportArtifactRevisions();
  }

  // ---------------------------------------------------------------------------
  // Queue all. Any page with a `data-lavish-question` gets one bar at its end: a note for the
  // whole page, Copy, Queue all and Queue all and send. It stays docked to the bottom of the
  // viewport while the page scrolls and rests after the last question, so the reviewer never
  // depends on the author writing a page-level button. A question without its own multi-line
  // field gets an "Add note" toggle, so a proper note is always possible. Notes ride on the
  // prompt they belong to and survive a live reload. `<html data-lavish-queue-all="off">` turns
  // the bar off; `data-lavish-note="off"` on <html> or on a question turns the notes off.
  // ---------------------------------------------------------------------------

  let queueAllShadow = null;
  let queueAllRefreshTimer = 0;
  let queueAllLastResult = "";
  let copySequence = 0;
  const pendingCopies = new Map();

  // Typing in a note or the bar is Lavish's business: these composed events would otherwise reach
  // the page's own handlers, retargeted to a Lavish host inside the author's form.
  const LAVISH_UI_PRIVATE_EVENTS = [
    "keydown",
    "keypress",
    "keyup",
    "beforeinput",
    "input",
    "compositionstart",
    "compositionupdate",
    "compositionend",
  ];
  const LAVISH_UI_TOKENS =
    'color-scheme:light dark;--card:light-dark(oklch(1 0 0 / .95),oklch(0.212 0.019 322.12 / .95));--field:light-dark(oklch(1 0 0),oklch(0.145 0.008 326));--muted:light-dark(oklch(0.96 0.003 325.6),oklch(0.263 0.024 320.12));--muted-foreground:light-dark(oklch(0.542 0.034 322.5),oklch(0.711 0.019 323.02));--foreground:light-dark(oklch(0.145 0.008 326),oklch(0.985 0 0));--primary:light-dark(oklch(0.514 0.222 16.935),oklch(0.455 0.188 13.697));--primary-hover:light-dark(oklch(0.455 0.188 13.697),oklch(0.514 0.222 16.935));--primary-foreground:oklch(0.969 0.015 12.422);--border-color:light-dark(oklch(0.922 0.005 325.62),oklch(1 0 0 / 12%));font-family:"Inter Variable",Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif';
  const LAVISH_UI_BASE =
    ':host([data-theme="light"]){color-scheme:light}:host([data-theme="dark"]){color-scheme:dark}*{box-sizing:border-box}:focus-visible{outline:2px solid var(--primary);outline-offset:2px}' +
    "textarea{display:block;width:100%;min-height:2.6em;max-height:40vh;resize:vertical;field-sizing:content;padding:8px 10px;border:1px solid var(--border-color);border-radius:0;background:var(--field);color:var(--foreground);font:inherit;font-size:14px;line-height:1.45}" +
    "textarea::placeholder{color:var(--muted-foreground)}textarea:focus{border-color:var(--primary);outline:none}";

  const QUEUE_ALL_CSS =
    ":host{all:initial;display:block;position:sticky;bottom:0;z-index:2147483000;margin-top:32px;width:100%;flex-basis:100%;grid-column:1/-1;" +
    LAVISH_UI_TOKENS +
    "}" +
    LAVISH_UI_BASE +
    ".bar{display:flex;flex-direction:column;gap:8px;padding:12px 16px;background:var(--card);color:var(--foreground);border-top:1px solid var(--border-color);box-shadow:0 -8px 24px rgba(0,0,0,.08);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);font-size:14px;line-height:1.4}" +
    ".row{display:flex;flex-wrap:wrap;align-items:center;gap:10px 16px}" +
    ".text{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 240px}.title{font-weight:700}.status{color:var(--muted-foreground);font-size:13px}" +
    ".open{display:inline;padding:0;border:0;background:none;color:inherit;font:inherit;text-decoration:underline;text-underline-offset:2px;cursor:pointer}" +
    ".actions{display:flex;flex-wrap:wrap;gap:8px;margin-left:auto}" +
    "button.act{border:1px solid transparent;border-radius:0;padding:9px 14px;font-family:inherit;font-weight:700;font-size:13px;line-height:1.1;cursor:pointer;white-space:nowrap}" +
    ".primary{background:var(--primary);color:var(--primary-foreground)}.primary:hover{background:var(--primary-hover)}" +
    ".secondary{background:var(--muted);color:var(--foreground);border-color:var(--border-color)}.secondary:hover{border-color:var(--muted-foreground)}" +
    ".ghost{background:transparent;color:var(--foreground);border-color:var(--border-color)}.ghost:hover{background:var(--muted)}" +
    "button:disabled{opacity:.5;cursor:not-allowed}" +
    ".note textarea{min-height:2.6em}.note.is-collapsed textarea{max-height:2.6em;overflow:hidden}" +
    ".manual{display:flex;flex-direction:column;gap:4px}.manual[hidden]{display:none}.manual span{font-size:12px;color:var(--muted-foreground)}" +
    ".short{display:none}" +
    // On a phone the bar is one compact block, so it never takes a third of the screen.
    "@media (max-width:560px){.bar{padding:8px 12px;gap:6px}.title{display:none}.status{font-size:12px}.actions{width:100%;margin-left:0;flex-wrap:nowrap;gap:6px}.actions .act{flex:1 1 auto;padding:8px 6px;font-size:12px}.long{display:none}.short{display:inline}}" +
    "@media print{:host{display:none}}";

  const NOTE_CSS =
    ":host{all:initial;display:block;margin:8px 0 0;" +
    LAVISH_UI_TOKENS +
    "}" +
    LAVISH_UI_BASE +
    ".toggle{padding:2px 0;border:0;background:none;color:var(--muted-foreground);font:inherit;font-size:13px;cursor:pointer;text-decoration:underline;text-underline-offset:2px}.toggle:hover{color:var(--foreground)}" +
    ".hint{margin-top:4px;font-size:12px;color:var(--muted-foreground)}[hidden]{display:none!important}@media print{:host{display:none}}";

  function questionKey(scope) {
    return String(scope?.getAttribute?.("data-lavish-question") || "").trim() || "Question";
  }

  function notesOff(scope) {
    return (
      isQueueAllOff(document.documentElement.getAttribute("data-lavish-note")) ||
      isQueueAllOff(scope?.getAttribute?.("data-lavish-note"))
    );
  }

  function queueAllQuestions() {
    return topLevelQuestionScopes(document).map((scope) => {
      const key = questionKey(scope);
      const fields = readQuestionFields(scope);
      const lines = formatAnswerLines(fields);
      const values = fields.map((field) => field.value).join("; ");
      const note = String(questionNotes.get(key) || "").trim();
      return {
        scope,
        key,
        title: questionTitle(scope),
        lines,
        values,
        note,
        answered: lines.length > 0 || Boolean(note),
      };
    });
  }

  function queueAllWanted() {
    if (isQueueAllOff(document.documentElement.getAttribute("data-lavish-queue-all"))) return false;
    // The author built a page-level control and marked it: theirs wins, no second bar.
    if (document.querySelector("body [data-lavish-queue-all]")) return false;
    return topLevelQuestionScopes(document).length > 0;
  }

  // The note that rides on a queued prompt: the one of the question the prompt came from.
  function noteForElement(element) {
    const scope = element?.closest?.("[data-lavish-question]");
    if (!scope) return "";
    const top = topLevelQuestionScopes(document).find((candidate) => candidate.contains(scope));
    return String(questionNotes.get(questionKey(top || scope)) || "").trim();
  }

  function setQuestionNote(key, text) {
    if (String(text || "").trim()) questionNotes.set(key, String(text).slice(0, 8000));
    else questionNotes.delete(key);
    scheduleReviewStateReport();
    queueAllLastResult = "";
    scheduleQueueAllRefresh();
  }

  function notesState() {
    const notes = {};
    for (const [key, text] of questionNotes) notes[key] = text;
    if (pageNote.trim()) notes.__page = pageNote.slice(0, 8000);
    return notes;
  }

  function restoreNotes(notes) {
    if (!notes || typeof notes !== "object") return;
    for (const [key, text] of Object.entries(notes)) {
      if (typeof text !== "string" || !text.trim()) continue;
      if (key === "__page") pageNote = text;
      else questionNotes.set(key, text);
    }
    for (const [scope, host] of noteHosts) renderNoteHost(host, questionKey(scope));
    const area = queueAllShadow?.querySelector(".note textarea");
    if (area && pageNote && !area.value) area.value = pageNote;
    renderQueueAllStatus();
  }

  // One "Add note" toggle per question without a multi-line field of its own.
  function mountQuestionNotes() {
    const scopes = topLevelQuestionScopes(document);
    const keys = new Set();
    for (const scope of scopes) {
      const key = questionKey(scope);
      keys.add(scope);
      const existing = noteHosts.get(scope);
      if (notesOff(scope) || hasOwnNoteField(scope)) {
        if (existing) {
          existing.remove();
          noteHosts.delete(scope);
        }
        continue;
      }
      if (existing && existing.isConnected && scope.contains(existing)) continue;
      const host = document.createElement("div");
      host.setAttribute("data-lavish-ui", "question-note");
      const shadowRoot = host.attachShadow({ mode: "open" });
      for (const type of LAVISH_UI_PRIVATE_EVENTS) {
        shadowRoot.addEventListener(type, (event) => event.stopPropagation());
      }
      const style = document.createElement("style");
      style.textContent = NOTE_CSS;
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "toggle";
      toggle.textContent = "Add note";
      const area = document.createElement("textarea");
      area.rows = 2;
      area.placeholder = "Your note on this question: context, a condition, another idea";
      area.setAttribute("aria-label", "Note on " + key);
      const hint = document.createElement("div");
      hint.className = "hint";
      hint.textContent = "Goes with this answer, and with Queue all.";
      toggle.addEventListener("click", () => {
        area.hidden = false;
        hint.hidden = false;
        toggle.hidden = true;
        area.focus();
      });
      area.addEventListener("input", () => setQuestionNote(key, area.value));
      shadowRoot.append(style, toggle, area, hint);
      // In a card, above the row that holds the send button; in a plain form, after everything,
      // so an inline button keeps its line.
      const submitter = questionSubmitter(scope);
      const row = submitter && submitter.parentElement !== scope ? submitter.parentElement : null;
      if (row && row.parentElement && scope.contains(row)) row.parentElement.insertBefore(host, row);
      else scope.appendChild(host);
      noteHosts.set(scope, host);
      applyHostTheme(host);
      renderNoteHost(host, key);
    }
    for (const [scope, host] of noteHosts) {
      if (!keys.has(scope)) {
        host.remove();
        noteHosts.delete(scope);
      }
    }
  }

  function renderNoteHost(host, key) {
    const root = host.shadowRoot;
    if (!root) return;
    const text = questionNotes.get(key) || "";
    const area = root.querySelector("textarea");
    const toggle = root.querySelector(".toggle");
    const hint = root.querySelector(".hint");
    const open = Boolean(text) || (area && root.activeElement === area);
    if (area && text && area.value !== text) area.value = text;
    if (area) area.hidden = !open;
    if (hint) hint.hidden = !open;
    if (toggle) toggle.hidden = open;
  }

  function mountQueueAllBar() {
    if (queueAllHost) return;
    const host = document.createElement("div");
    host.setAttribute("data-lavish-ui", "queue-all");
    queueAllHost = host;
    queueAllShadow = host.attachShadow({ mode: "open" });
    for (const type of LAVISH_UI_PRIVATE_EVENTS) {
      queueAllShadow.addEventListener(type, (event) => event.stopPropagation());
    }
    const style = document.createElement("style");
    style.textContent = QUEUE_ALL_CSS;
    const bar = document.createElement("section");
    bar.className = "bar";
    bar.setAttribute("aria-label", "Queue all answers");
    bar.innerHTML =
      '<div class="note is-collapsed"><textarea rows="1" aria-label="Note for the agent on the whole page" placeholder="Note for the agent on the whole page (optional): a new idea, a condition, what you would do instead"></textarea></div>' +
      '<div class="manual" hidden><span>The browser blocked the clipboard: the answers are selected below, press Cmd+C or Ctrl+C.</span><textarea readonly rows="6" aria-label="Answers to copy"></textarea></div>' +
      '<div class="row"><div class="text"><span class="title">Your answers</span><span class="status" role="status" aria-live="polite"></span></div>' +
      '<div class="actions">' +
      '<button type="button" class="act ghost" data-act="copy" title="Copy every answer and note as text">Copy</button>' +
      '<button type="button" class="act secondary" data-act="queue" title="Queue every answer; you can still add a message before sending"><span class="long">Queue all answers</span><span class="short">Queue</span></button>' +
      '<button type="button" class="act primary" data-act="send" title="Queue every answer and send them to the agent now"><span class="long">Queue all and send</span><span class="short">Send all</span></button>' +
      "</div></div>";
    const noteBox = bar.querySelector(".note");
    const noteArea = /** @type {HTMLTextAreaElement | null} */ (bar.querySelector(".note textarea"));
    if (noteArea && pageNote) noteArea.value = pageNote;
    noteArea?.addEventListener("focus", () => noteBox?.classList.remove("is-collapsed"));
    noteArea?.addEventListener("blur", () => {
      if (!noteArea.value.trim()) noteBox?.classList.add("is-collapsed");
    });
    noteArea?.addEventListener("input", () => {
      pageNote = noteArea.value.slice(0, 8000);
      queueAllLastResult = "";
      scheduleReviewStateReport();
      renderQueueAllStatus();
    });
    bar.addEventListener("click", (event) => {
      const target = event.target instanceof Element ? event.target.closest("button") : null;
      if (!target) return;
      const act = target.getAttribute("data-act");
      if (act === "queue") runQueueAll(false);
      else if (act === "send") runQueueAll(true);
      else if (act === "copy") copyQueueAllAnswers();
      else if (act === "open") focusQuestion(target.getAttribute("data-key") || "");
    });
    queueAllShadow.append(style, bar);
    (document.body || document.documentElement).appendChild(host);
    applyHostTheme(host);
  }

  function renderQueueAllStatus() {
    if (!queueAllShadow) return;
    const questions = queueAllQuestions();
    const summary = summarizeQuestions(questions);
    const status = queueAllShadow.querySelector(".status");
    const queueButton = queueAllShadow.querySelector('[data-act="queue"]');
    const sendButton = queueAllShadow.querySelector('[data-act="send"]');
    const longLabel = queueButton?.querySelector(".long");
    if (longLabel) longLabel.textContent = queueAllButtonLabel(summary);
    const sendable = summary.answered > 0 || Boolean(pageNote.trim());
    for (const button of [queueButton, sendButton]) if (button) button.disabled = !sendable;
    if (!status) return;
    status.textContent = queueAllLastResult ? queueAllLastResult + " " : "";
    const text = queueAllStatusText(summary);
    const openAt = text.indexOf("Open: ");
    if (openAt < 0 || summary.missing.length > 6) {
      status.append(text);
      return;
    }
    // Each open question is a link that scrolls to it.
    status.append(text.slice(0, openAt + 6));
    summary.missing.forEach((key, index) => {
      if (index) status.append(", ");
      const link = document.createElement("button");
      link.type = "button";
      link.className = "open";
      link.setAttribute("data-act", "open");
      link.setAttribute("data-key", key);
      link.textContent = key;
      status.append(link);
    });
    status.append(".");
  }

  function focusQuestion(key) {
    const question = queueAllQuestions().find((entry) => entry.key === key);
    if (!question) return;
    question.scope.scrollIntoView({ block: "center", behavior: "smooth" });
    const first = question.scope.querySelector("input:not([type=hidden]), select, textarea, button");
    if (first && typeof first.focus === "function") first.focus({ preventScroll: true });
  }

  // Runs each question's own Queue answer control, so the prompt is the one the author wrote, and
  // queuePrompt adds the question's note to it. A question whose control queued nothing (no
  // handler, no button, or only a note) still goes, as plain text. The note for the whole page
  // rides on the closing summary.
  function runQueueAll(send) {
    const returnFocus = /** @type {HTMLElement | null} */ (queueAllShadow?.activeElement || null);
    const questions = queueAllQuestions();
    const queued = [];
    const open = [];
    const keepOnPage = (event) => event.preventDefault();
    document.addEventListener("submit", keepOnPage, true);
    // The status line confirms the batch, so no floating check: document.body draws none.
    queueAllAckAnchor = document.body;
    try {
      for (const question of questions) {
        const { scope, key, lines, values, note } = question;
        const invalid = scope.tagName === "FORM" && typeof scope.checkValidity === "function" && !scope.checkValidity();
        if ((!lines.length && !note) || invalid) {
          open.push(key);
          continue;
        }
        const before = queuedPromptCount;
        if (lines.length) {
          const submitter = questionSubmitter(scope);
          // A handler that reads document.activeElement then points at this question, not the bar.
          if (submitter && typeof submitter.focus === "function") submitter.focus({ preventScroll: true });
          try {
            if (scope.tagName === "FORM" && typeof scope.requestSubmit === "function") {
              const usable = submitter && submitter.form === scope && submitter.type === "submit";
              if (usable) scope.requestSubmit(submitter);
              else scope.requestSubmit();
            } else if (submitter && typeof submitter.click === "function") {
              submitter.click();
            }
          } catch {
            // A page handler that throws still gets the plain-text answer below.
          }
        }
        if (queuedPromptCount === before) {
          queuePrompt(lines.length ? fallbackAnswerPrompt(key, lines) : `Answer to ${key}: no option chosen.`, {
            tag: "answer",
            text: (key + ": " + (lines[0] || "note")).slice(0, 120),
            element: scope,
            data: { question: key, answer: lines },
          });
        }
        queued.push({ key, answer: values, note: Boolean(note) });
      }
      if (queued.length || pageNote.trim()) {
        queuePrompt(batchSummaryPrompt(queued, open, pageNote), {
          tag: "queue-all",
          text:
            "Queue all: " +
            queued.length +
            " of " +
            questions.length +
            " answered" +
            (pageNote.trim() ? ", with a note" : ""),
          // Pinned on the bar, where the batch came from, not on the page's top corner.
          element: queueAllHost || document.body,
          queueKey: "lavish-queue-all",
        });
      }
    } finally {
      document.removeEventListener("submit", keepOnPage, true);
      queueAllAckAnchor = null;
      // Pressing Queue all walked focus through every question's button: give it back.
      if (returnFocus && typeof returnFocus.focus === "function") returnFocus.focus({ preventScroll: true });
    }
    const sent = queued.length || pageNote.trim();
    if (send && sent) {
      sendQueuedPrompts();
      clearSentNotes(queued.map((entry) => entry.key));
    }
    queueAllLastResult = sent
      ? (queued.length === 1 ? "1 answer " : queued.length + " answers ") + (send ? "sent." : "queued.")
      : "Nothing to queue yet: answer a question or write a note first.";
    renderQueueAllStatus();
  }

  // Sent notes are done: they must not ride on the next prompt from the same question.
  function clearSentNotes(keys) {
    for (const key of keys) questionNotes.delete(key);
    pageNote = "";
    for (const [scope, host] of noteHosts) {
      const area = host.shadowRoot?.querySelector("textarea");
      if (area && !questionNotes.has(questionKey(scope))) area.value = "";
      renderNoteHost(host, questionKey(scope));
    }
    const pageArea = queueAllShadow?.querySelector(".note textarea");
    if (pageArea) pageArea.value = "";
    queueAllShadow?.querySelector(".note")?.classList.add("is-collapsed");
    scheduleReviewStateReport();
  }

  // Copy goes three ways, so it works wherever the page runs: a copy inside this click, the
  // chrome's clipboard (the sandboxed frame may be refused it), and, when both fail, the text
  // shown selected for Cmd+C.
  function copyQueueAllAnswers() {
    const text = copyAllText(queueAllQuestions(), pageNote, document.title);
    const manual = queueAllShadow?.querySelector(".manual");
    if (manual) manual.hidden = true;
    if (!text) {
      queueAllLastResult = "Nothing to copy yet.";
      renderQueueAllStatus();
      return;
    }
    const copiedHere = copyInThisFrame(text);
    const id = "c" + ++copySequence;
    pendingCopies.set(id, { text, copiedHere });
    if (pendingCopies.size > 10) pendingCopies.delete(pendingCopies.keys().next().value);
    postArtifactMessage("lavish:copyText", { id, text });
    queueAllLastResult = copiedHere ? "Answers copied." : "Copying...";
    renderQueueAllStatus();
    // No answer from the chrome (an old Lavish, or a page opened elsewhere): the local result stands.
    window.setTimeout(() => {
      if (!pendingCopies.has(id)) return;
      pendingCopies.delete(id);
      if (!copiedHere) showManualCopy(text);
    }, 1500);
  }

  function copyInThisFrame(text) {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("data-lavish-ui", "copy");
    area.setAttribute("aria-hidden", "true");
    area.style.cssText = "position:fixed;left:-10000px;top:0;opacity:0";
    const focused = /** @type {HTMLElement | null} */ (document.activeElement);
    (document.body || document.documentElement).appendChild(area);
    area.select();
    let copied;
    try {
      copied = document.execCommand("copy");
    } catch {
      copied = false;
    }
    area.remove();
    if (focused && typeof focused.focus === "function") focused.focus({ preventScroll: true });
    return copied;
  }

  function handleCopyResult(msg) {
    const pending = pendingCopies.get(msg.id);
    if (!pending) return;
    pendingCopies.delete(msg.id);
    if (msg.ok || pending.copiedHere) {
      queueAllLastResult = "Answers copied.";
      renderQueueAllStatus();
      return;
    }
    showManualCopy(pending.text);
  }

  function showManualCopy(text) {
    const manual = queueAllShadow?.querySelector(".manual");
    const area = manual?.querySelector("textarea");
    if (!manual || !area) return;
    manual.hidden = false;
    area.value = text;
    area.focus();
    area.select();
    queueAllLastResult = "Select and copy the answers above.";
    renderQueueAllStatus();
  }

  function refreshQueueAll() {
    queueAllRefreshTimer = 0;
    if (!document.body) return;
    mountQuestionNotes();
    if (!queueAllWanted()) {
      if (queueAllHost) {
        queueAllHost.remove();
        queueAllHost = null;
        queueAllShadow = null;
      }
      return;
    }
    mountQueueAllBar();
    // Content the page adds later goes above the bar: the bar stays last.
    if (queueAllHost && document.body.lastElementChild !== queueAllHost) {
      const tail = document.body.lastElementChild;
      if (!(tail && tail.matches("script, template, style"))) document.body.appendChild(queueAllHost);
    }
    renderQueueAllStatus();
  }

  function scheduleQueueAllRefresh() {
    if (queueAllRefreshTimer) return;
    queueAllRefreshTimer = window.setTimeout(refreshQueueAll, 150);
  }

  for (const type of ["change", "input"]) {
    document.addEventListener(type, (event) => {
      const el = event.target;
      if (el instanceof Element && el.closest("[data-lavish-question]")) {
        queueAllLastResult = "";
        scheduleQueueAllRefresh();
      }
    });
  }
  new MutationObserver((records) => {
    // Lavish's own hosts coming and going are not news.
    const own = (node) => node === queueAllHost || (node instanceof Element && node.hasAttribute("data-lavish-ui"));
    if (records.every((record) => [...record.addedNodes, ...record.removedNodes].every(own))) return;
    scheduleQueueAllRefresh();
  }).observe(document.documentElement, { childList: true, subtree: true });
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", refreshQueueAll, { once: true });
  } else {
    refreshQueueAll();
  }
}
