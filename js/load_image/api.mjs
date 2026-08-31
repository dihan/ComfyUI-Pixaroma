import { app } from "/scripts/app.js";
import { pixApiUrl } from "../shared/api_url.mjs";
import { notifyGraphChanged } from "../shared/graph_changed.mjs";
import { isGraphLoading } from "../shared/graph_loading.mjs";

// Split "Studio1/cat.png" into {subfolder:"Studio1", filename:"cat.png"}.
// ComfyUI's input/ folder can hold subfolders; the native image_upload combo
// values include the path-prefixed names (e.g. "Studio1/cat.png"). The /view
// endpoint expects subfolder + filename as SEPARATE query params - if we send
// the slash inside `filename=` and leave subfolder empty, the preview fetch
// silently 404s on some Comfy builds. Always split before building the URL.
export function splitFilenameSubfolder(path) {
  if (!path) return { subfolder: "", filename: "" };
  const norm = String(path).replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  if (idx < 0) return { subfolder: "", filename: norm };
  return { subfolder: norm.slice(0, idx), filename: norm.slice(idx + 1) };
}

/**
 * Split ComfyUI's type annotation off a combo value.
 *
 * A value can be `clipspace-painted-masked-123.png [input]` - MEASURED, that is
 * exactly what the widget holds after a Mask Editor save. The annotation names
 * the folder the file lives in, and it must NEVER reach the `filename` query
 * parameter: doing so produced `...png+[input]` in the URL, a guaranteed 404,
 * and because the preview then never matched the widget the reconcile refetched
 * on every setup forever. Found by masking a real image and reloading.
 */
export function splitTypeAnnotation(value) {
  const s = String(value ?? "");
  const m = s.match(/^(.*?)\s*\[(input|output|temp)\]\s*$/i);
  if (!m) return { name: s, type: "input" };
  return { name: m[1], type: m[2].toLowerCase() };
}

export function folderSourceOf(value) {
  return splitTypeAnnotation(value).type === "output" ? "output" : "input";
}

export function valuesInFolder(values, folder) {
  const want = folder === "output" ? "output" : "input";
  return (values || []).filter((v) => folderSourceOf(v) === want);
}

export function valuesInOutputSubfolder(values, subfolder = "") {
  const sub = subfolder || "";
  return valuesInFolder(values, "output").filter((v) => {
    const { name } = splitTypeAnnotation(v);
    return splitFilenameSubfolder(name).subfolder === sub;
  });
}

function asOutputValue(value) {
  const { name, type } = splitTypeAnnotation(value);
  return type === "output" ? String(value) : `${name} [output]`;
}

/** Unique output subfolder paths (and their parents) from combo/file values. */
function foldersFromFiles(files) {
  const set = new Set();
  for (const v of files || []) {
    const { name } = splitTypeAnnotation(v);
    let sub = splitFilenameSubfolder(name).subfolder;
    while (sub) {
      set.add(sub);
      const i = sub.lastIndexOf("/");
      sub = i < 0 ? "" : sub.slice(0, i);
    }
  }
  return [...set].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}

export function displayImageName(value) {
  if (!value) return "";
  const { name } = splitTypeAnnotation(value);
  return splitFilenameSubfolder(name).filename || name;
}

function isLikelyImage(value) {
  const { name } = splitTypeAnnotation(value);
  return /\.(png|jpe?g|jfif|webp|gif|bmp|tiff?|avif)$/i.test(name);
}

function fileListFromResponse(data) {
  if (Array.isArray(data)) return data.filter((v) => typeof v === "string");
  if (Array.isArray(data?.files)) return data.files.filter((v) => typeof v === "string");
  return [];
}

const OUTPUT_LIST_CAP = 400;

async function fetchWithTimeout(url, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { cache: "no-store", signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

export async function fetchFolderListing(folder, subfolder = "") {
  const kind = folder === "output" ? "output" : "input";
  const sub = String(subfolder || "");
  // Pixaroma route: one directory of files + a `folders` sidebar list.
  // Older servers omit `folders` and return a recursive file list — derive
  // the sidebar from those paths so Output still shows PIX / ComfyUI / etc.
  try {
    const resp = await fetchWithTimeout(
      pixApiUrl(`/pixaroma/api/load_image/files?folder=${encodeURIComponent(kind)}&subfolder=${encodeURIComponent(sub)}`),
      3500
    );
    if (resp.ok) {
      const json = await resp.json();
      let files = fileListFromResponse(json);
      if (kind === "output") files = files.map(asOutputValue).filter(isLikelyImage);
      const folders = Array.isArray(json?.folders)
        ? json.folders.filter((v) => typeof v === "string")
        : foldersFromFiles(files);
      if (kind === "output") {
        files = valuesInOutputSubfolder(files, sub).slice(0, OUTPUT_LIST_CAP);
      }
      return { files, folders };
    }
  } catch { /* fall through */ }
  if (kind === "output" && !sub) {
    const urls = [`/internal/files/${kind}`, pixApiUrl(`/internal/files/${kind}`)];
    const seen = new Set();
    for (const url of urls) {
      if (!url || seen.has(url)) continue;
      seen.add(url);
      try {
        const resp = await fetchWithTimeout(url, 3500);
        if (!resp.ok) continue;
        const files = fileListFromResponse(await resp.json()).map(asOutputValue).filter(isLikelyImage);
        return {
          files: valuesInOutputSubfolder(files, sub).slice(0, OUTPUT_LIST_CAP),
          folders: foldersFromFiles(files),
        };
      } catch { /* next */ }
    }
  }
  throw new Error(`Could not list ${kind} images`);
}

export async function fetchFolderFiles(folder, subfolder = "") {
  const { files } = await fetchFolderListing(folder, subfolder);
  return files;
}

export function setNodeBusy(node, on, label = "Loading…") {
  if (!node) return;
  node._pixLiBusyCount = Math.max(0, (node._pixLiBusyCount || 0) + (on ? 1 : -1));
  const root = node._pixLiRoot || node._pixLmRoot;
  const el = root?.querySelector('[data-role="busy"]');
  if (!el) return;
  const show = node._pixLiBusyCount > 0;
  el.classList.toggle("show", show);
  el.hidden = !show;
  if (on && label) {
    const lbl = el.querySelector('[data-role="busy-label"]');
    if (lbl) lbl.textContent = label;
  }
}

export async function applyFolderSource(node, folder, { selectNewest = false, keepCurrent = true, subfolder, updateSelection = true } = {}) {
  const w = node._pixLiImageWidget;
  if (!w) return;
  // Input files already live on the combo from Python INPUT_TYPES. Re-listing
  // them via the API is slow and can drop subfolder paths. Just switch selection.
  if (folder !== "output") {
    const inFolder = valuesInFolder(w.options?.values || [], "input");
    const cur = w.value;
    let next = "";
    if (keepCurrent && cur && folderSourceOf(cur) === "input" && inFolder.includes(cur)) next = cur;
    else if (selectNewest || !cur || folderSourceOf(cur) !== "input") next = inFolder[0] || "";
    else next = cur;
    if (updateSelection && next && next !== cur) setSelectedImage(node, next);
    node._pixLiOnFolderChanged?.();
    return;
  }
  const sub = subfolder != null ? String(subfolder) : (node._pixLiOutputSubfolder || "");
  node._pixLiOutputSubfolder = sub;
  setNodeBusy(node, true, "Loading output folder…");
  try {
    const { files, folders } = await fetchFolderListing("output", sub);
    node._pixLiOutputFolders = folders;
    if (!w.options) w.options = {};
    const kept = valuesInFolder(w.options.values || [], "input");
    const cur = w.value;
    const keepCur = (cur && folderSourceOf(cur) === "output" && !files.includes(cur)) ? [cur] : [];
    w.options.values = kept.concat(keepCur, files);
    const inFolder = files;
    let next = "";
    if (keepCurrent && cur && folderSourceOf(cur) === "output" && inFolder.includes(cur)) {
      next = cur;
    } else if (selectNewest || !cur || folderSourceOf(cur) !== "output") {
      next = inFolder[0] || "";
    } else {
      next = cur;
    }
    if (updateSelection) {
      if (next) setSelectedImage(node, next);
      else {
        w.value = "";
        node._pixLiSelectedFilename = "";
        node._pixLiOnFilenameChanged?.("");
        node.graph?.setDirtyCanvas?.(true, true);
      }
    }
    node._pixLiOnFolderChanged?.();
  } finally {
    setNodeBusy(node, false);
  }
}

export function paintFolderToggle(node, folder) {
  const root = node._pixLiRoot || node._pixLmRoot;
  if (!root) return;
  const isOut = folder === "output";
  root.querySelector('[data-role="folder-input"]')?.classList.toggle("active", !isOut);
  root.querySelector('[data-role="folder-output"]')?.classList.toggle("active", isOut);
  root.querySelector('[data-role="folder-refresh"]')?.classList.toggle("show", isOut);
}

/** Keep a restored `name [output]` value in the combo so ComfyUI does not blank it. */
export function ensureComboHasValue(node) {
  const w = node._pixLiImageWidget;
  if (!w?.value) return;
  if (!w.options) w.options = {};
  const values = w.options.values || (w.options.values = []);
  if (!values.includes(w.value)) values.push(w.value);
}

export function currentFolder(node, readState) {
  // Prefer the Input/Output toggle the user last chose, not the widget value.
  // Otherwise clicking Output (fetch still in flight) still opened the Input list.
  try {
    if (typeof readState === "function" && readState(node).folder === "output") return "output";
    const raw = node.properties?.loadImagePixState;
    if (typeof raw === "string" && raw) {
      const st = JSON.parse(raw);
      if (st.folder === "output") return "output";
    }
  } catch { /* ignore */ }
  const w = node._pixLiImageWidget;
  if (w?.value) return folderSourceOf(w.value) === "output" ? "output" : "input";
  return "input";
}

export function syncFolderToggleFromWidget(node, { readState, writeState } = {}) {
  const folder = currentFolder(node, readState);
  if (!isGraphLoading() && typeof writeState === "function" && typeof readState === "function") {
    const cur = readState(node);
    if (cur.folder !== folder) writeState(node, { ...cur, folder });
  }
  paintFolderToggle(node, folder);
}

export async function setNodeFolder(node, folder, { readState, writeState, selectNewest = false, keepCurrent = true, subfolder } = {}) {
  const next = folder === "output" ? "output" : "input";
  if (typeof writeState === "function" && typeof readState === "function") {
    const cur = readState(node);
    if (cur.folder !== next) writeState(node, { ...cur, folder: next });
  }
  paintFolderToggle(node, next);
  await applyFolderSource(node, next, { selectNewest, keepCurrent, subfolder });
}

export async function restoreNodeFolder(node, { readState, onChanged } = {}) {
  ensureComboHasValue(node);
  const folder = currentFolder(node, readState);
  paintFolderToggle(node, folder);
  if (folder === "output") {
    const w = node._pixLiImageWidget;
    const { name } = splitTypeAnnotation(w?.value);
    const sub = splitFilenameSubfolder(name).subfolder || "";
    try {
      await applyFolderSource(node, "output", {
        keepCurrent: true,
        selectNewest: false,
        subfolder: sub,
        updateSelection: false,
      });
    } catch (err) {
      console.warn("[PixaromaLoadImage] output list failed", err);
    }
  }
  onChanged?.();
}

export function markFolderInput(node, { readState, writeState } = {}) {
  if (typeof writeState === "function" && typeof readState === "function") {
    const cur = readState(node);
    if (cur.folder !== "input") writeState(node, { ...cur, folder: "input" });
  }
  paintFolderToggle(node, "input");
}

export function bindFolderToggle(node, { readState, writeState, onChanged } = {}) {
  const root = node._pixLiRoot || node._pixLmRoot;
  if (!root) return;
  const go = async (folder, opts) => {
    try {
      await setNodeFolder(node, folder, { readState, writeState, ...opts });
    } catch (err) {
      console.error("[PixaromaLoadImage] folder list failed", err);
      alert("Could not list images: " + (err.message || err));
    }
    onChanged?.();
  };
  root.querySelector('[data-role="folder-input"]')?.addEventListener("click", (e) => {
    e.stopPropagation();
    go("input", { keepCurrent: true, selectNewest: false });
  });
  root.querySelector('[data-role="folder-output"]')?.addEventListener("click", (e) => {
    e.stopPropagation();
    go("output", { keepCurrent: true, selectNewest: false, subfolder: "" });
  });
  root.querySelector('[data-role="folder-refresh"]')?.addEventListener("click", (e) => {
    e.stopPropagation();
    go("output", { keepCurrent: false, selectNewest: true, subfolder: node._pixLiOutputSubfolder || "" });
  });
}

// Fetch the image from ComfyUI's /view route and assign it to node.imgs so
// the native bottom-of-node preview updates. ComfyUI populates node.imgs
// automatically on workflow load via the image_upload combo's setter, but
// when we set widget.value programmatically the setter does NOT fire - so
// without this helper the preview stays stuck on the previously-loaded file.
//
// Defensive race-condition fix (issue #38 family): rapid pick-A-then-B picks
// queue two concurrent fetches; img.onload fires in LOAD order, not call
// order, so a slow A landing after a fast B would clobber node.imgs back to A.
// Per-node monotonic request-id discards stale onloads.
/**
 * Is the picture currently in `node.imgs` actually the file `filename` names?
 *
 * Needed on the LOAD path. ComfyUI populates node.imgs from the image_upload
 * combo's setter, but a restored workflow does not always fire it, so a node
 * can end up holding the PREVIOUS workflow's picture while its widget, its
 * filename cache and its origName all correctly name the new one. Reported
 * 2026-08-05 after switching workflows: the picker read one file and the
 * preview showed another.
 *
 * This is not cosmetic. node.imgs feeds the INPUT size card (the node reported
 * 1024x1024 for an image that is 1376x768) and is what Mask Editor and
 * Clipspace read.
 *
 * Compares the `filename` query parameter rather than a substring of the whole
 * URL, so a name that merely appears inside a subfolder or a cache-busting
 * parameter cannot produce a false match.
 */
export function previewMatches(node, filename) {
  const img = node?.imgs?.[0];
  if (!img?.src || !filename) return false;
  let loaded = null;
  try {
    loaded = new URL(img.src, window.location.href).searchParams.get("filename");
  } catch {
    loaded = decodeURIComponent(img.src).match(/[?&]filename=([^&]*)/)?.[1] ?? null;
  }
  if (loaded == null) return false;
  // Normalise BOTH sides. Our own updateNativePreview strips the annotation
  // before building the URL, but ComfyUI's native image_upload setter does NOT:
  // on a workflow load it sets node.imgs with `filename=...png+[input]` (that
  // URL works, its /view parses the annotation server-side). MEASURED after a
  // Mask Editor save plus a reload. Stripping only the widget side meant the
  // two could never agree behind a core-populated preview, so the reconcile
  // refetched on every single setup - wasteful, and it made "match" a
  // permanently false signal.
  const bare = (v) => splitFilenameSubfolder(splitTypeAnnotation(v).name).filename;
  return bare(loaded) === bare(filename);
}

export function updateNativePreview(node, filename) {
  if (!filename) return;
  node._pixLiPreviewReqId = (node._pixLiPreviewReqId | 0) + 1;
  const myReq = node._pixLiPreviewReqId;
  setNodeBusy(node, true, "Loading image…");
  // Peel the type annotation off BEFORE splitting, and use it as the /view
  // `type`. A Mask Editor save leaves the widget holding
  // "clipspace-painted-masked-123.png [input]"; without this the annotation
  // ended up inside filename= as "...png+[input]", which 404s.
  const { name: bare, type } = splitTypeAnnotation(filename);
  const { subfolder, filename: name } = splitFilenameSubfolder(bare);
  const img = new Image();
  let settled = false;
  const done = (ok) => {
    if (settled) return;
    settled = true;
    setNodeBusy(node, false);
    if (node._pixLiPreviewReqId !== myReq) return; // stale, newer pick won
    if (!ok) {
      console.warn("[PixaromaLoadImage] preview fetch failed for", filename);
      return;
    }
    node.imgs = [img];
    node.graph?.setDirtyCanvas?.(true, true);
    node._pixLiOnImageLoaded?.();
  };
  img.onload = () => done(true);
  img.onerror = () => done(false);
  img.src = pixApiUrl(`/view?filename=${encodeURIComponent(name)}&type=${encodeURIComponent(type)}&subfolder=${encodeURIComponent(subfolder)}&t=${Date.now()}`);
  if (img.complete) done(!!img.naturalWidth);
}

/**
 * Point ComfyUI's OWN per-node picture store at the file we just picked.
 *
 * MEASURED 2026-08-10, from a Load Image Mini report ("still the wrong image")
 * with a screen recording: pick a new file, switch workflow tab, come back, and
 * the picker names the new file while the preview and the INPUT size card show
 * the OLD one.
 *
 * ComfyUI keeps a picture per node id in `app.nodeOutputs`. On a workflow
 * restore it replays that entry as a preview load AT THE SAME TIME as the load
 * the restored widget value triggers - two async fetches writing the same
 * `node.imgs`, so the one that finishes LAST wins. Core's native image combo
 * writes this store on every commit (its callback is
 * `node.imgs = undefined; setNodeOutputs(node, widget.value); ...`), so for a
 * native LoadImage both loads name the same file and the race cannot be seen.
 * Our DOM picker wrote only the widget, so the store kept naming the PREVIOUS
 * file and the two loads genuinely disagreed. Measured on real picks: the stale
 * load landed 3ms AFTER the correct one in one run and 3ms BEFORE it in
 * another - which is why the report was intermittent and why a quick retest
 * "looked fixed".
 *
 * Losing that race is not cosmetic: `node.imgs` also feeds the INPUT size card
 * and is what Mask Editor and Clipspace read, so the node reports the wrong
 * dimensions for the file it names, and a mask would be taken against the wrong
 * picture.
 *
 * Same shape as `notifyGraphChanged` below: a native widget quietly updates a
 * piece of core state that a DOM control has to update by hand. Keeping the
 * store in step removes the stale load at its source rather than trying to win
 * a race (verified: with this, core's two loads name the same file, exactly as
 * they do for its own LoadImage).
 */
function syncCoreImageStore(node, filename) {
  try {
    const store = app?.nodeOutputs;
    if (!store || node?.id == null) return;
    // Same normalising as the /view URL builder: the annotation names the
    // FOLDER, and must not be left inside the filename.
    const { name, type } = splitTypeAnnotation(filename);
    const { subfolder, filename: bare } = splitFilenameSubfolder(name);
    store[node.id] = { images: [{ filename: bare, subfolder, type }], animated: [false] };
  } catch (e) {
    // Degrade to the old behaviour (core may replay a stale preview on the next
    // restore) rather than breaking the pick itself.
    console.warn("[Pixaroma] could not sync ComfyUI's preview store", e);
  }
}

/**
 * Put the picture back after an EXTERNAL write left the node blank.
 *
 * MEASURED on frontend 1.47.12 in the CLASSIC renderer, from a user report that
 * "Copy/Paste (Clipspace) is not working" on both loaders. Instrumenting every
 * `node.imgs` write across one paste gives the whole story in three lines:
 *
 *   pasteFromClipspace   node.imgs = [the pasted picture]
 *   m.callback           node.imgs = undefined
 *   (nothing, ever)
 *
 * Core's paste assigns the picture, then fires the image widget's own callback,
 * whose first act is `node.imgs = undefined` before it re-derives the preview
 * from `app.nodeOutputs`. That re-derive is `syncLegacyNodeImgs`, and its first
 * line is `if (!vueNodesMode) return` - so in Classic nothing ever repopulates
 * it and the node is left naming the pasted file with no picture at all. It is
 * NOT our bug: ComfyUI's own LoadImage does exactly the same thing on the same
 * paste (verified with a real right-click, both directions), and in Nodes 2.0
 * both nodes are fine. We repair it anyway because the report lands on us, and
 * because a blank preview here is not cosmetic - `node.imgs` feeds the INPUT
 * size card and is what Mask Editor and a later Copy (Clipspace) read.
 *
 * Deliberately narrow, since it rides the widget-value setter that fires on
 * EVERY write:
 *   - `_pixLiPreviewReqId` unchanged since the write == none of our own pick
 *     paths started a fetch, so a normal pick never double-fetches (they write
 *     the value and THEN call updateNativePreview, which bumps the id).
 *   - `previewMatches` == the right picture is already loaded, so a paste whose
 *     source carried no `image` widget (a Save Image node: no callback fires, so
 *     core's own assignment survives) and the Mask Editor are left alone.
 *     MEASURED: this does NOT make us a no-op in Nodes 2.0 - core clears
 *     `node.imgs` there too, so at +0ms there is nothing to match and we fetch
 *     as well. Both fetches name the same file, so the picture is right either
 *     way; the cost is one extra local request per paste, and the benefit is
 *     that a regression in core's Nodes-2.0 repopulate cannot blank our nodes.
 *   - Never on the load path: node SETUP already reconciles the preview there,
 *     and the load path is the one place a stray write does damage.
 * A 0ms timer is enough because core's whole paste is synchronous; the measured
 * trace shows no further `node.imgs` write for at least 3 seconds after it.
 */
export function schedulePreviewRepair(node) {
  if (!node) return;
  const reqAtWrite = node._pixLiPreviewReqId | 0;
  clearTimeout(node._pixLiPreviewRepairT);
  node._pixLiPreviewRepairT = setTimeout(() => {
    node._pixLiPreviewRepairT = null;
    try {
      if (!node.graph) return;                                  // node removed
      if (isGraphLoading()) return;                             // setup owns the load path
      if ((node._pixLiPreviewReqId | 0) !== reqAtWrite) return;  // one of ours is already fetching
      const want = node._pixLiImageWidget?.value
        || (node.widgets || []).find((w) => w.name === "image")?.value;
      if (!want) return;
      if (previewMatches(node, want)) return;                    // right picture already there
      updateNativePreview(node, want);
    } catch (e) {
      console.warn("[Pixaroma] could not restore the node preview", e);
    }
  }, 0);
}

// Single source of truth for picking an image (dropdown click, arrow nav,
// upload, drag-drop, paste). Centralises:
//   - widget.value write
//   - per-node `_pixLiSelectedFilename` cache (defensive sync used by the
//     graphToPrompt hook, in case some Vue path resets widget.value back)
//   - native preview refresh (via updateNativePreview)
//   - dropdown label refresh (via the registered hook)
//   - dirty canvas
//   - telling ComfyUI's change tracker the workflow now differs from its file
// Call this instead of touching imageWidget.value directly in new code.
export function setSelectedImage(node, filename) {
  if (!filename) return;
  const w = node._pixLiImageWidget;
  if (!w) return;
  // Ensure the value exists in the combo's options - upload paths push first
  // then call this; arrow/dropdown paths already have it. Defensive only.
  if (!w.options) w.options = {};
  const values = w.options.values || (w.options.values = []);
  if (!values.includes(filename)) {
    values.push(filename);
    // Keep output files in their newest-first order; only sort input names.
    w.options.values = valuesInFolder(values, "input").slice().sort()
      .concat(valuesInFolder(values, "output"));
  }
  w.value = filename;
  node._pixLiSelectedFilename = filename;
  // Track the original (non-clipspace) name directly here too, not only via the
  // imageWidget.value setter — that setter is skipped when the widget's `value`
  // property is non-configurable, and every caller of this fn is a real pick
  // (dropdown / arrow / upload / paste), never a clipspace copy (issue #51).
  if (!/clipspace/i.test(filename)) node._pixLiOrigName = filename;
  // Before the preview fetch, so core's store already names the new file if
  // anything reads it while the image is in flight.
  syncCoreImageStore(node, filename);
  updateNativePreview(node, filename);
  node._pixLiOnFilenameChanged?.(filename);
  node.graph?.setDirtyCanvas?.(true, true);
  // setDirtyCanvas is only a REDRAW flag - it tells the change tracker nothing.
  // Our pick commits on `click`, which is AFTER the `mouseup` that core
  // snapshots on, so without this the pick is never recorded: the workflow is
  // never marked modified, ComfyUI never offers to save it, and reopening
  // restores the file's original image. Safe here because every caller of this
  // function is a real user pick (dropdown / arrow / upload / paste / drop) -
  // there is no load-path caller - and the helper re-checks isGraphLoading().
  notifyGraphChanged();
}

// Upload an image File/Blob to ComfyUI's /upload/image route and update the
// node's `image` combo widget to select the new file.
//
// Returns a Promise<string> resolving to the saved filename (or rejecting on
// network/HTTP error).

export async function uploadImageToInput(node, file, filenameHint = null) {
  setNodeBusy(node, true, "Uploading…");
  try {
    const form = new FormData();
    // ComfyUI's /upload/image accepts:
    //   image: the File/Blob
    //   subfolder: optional, defaults to ""
    //   overwrite: "true" / "false"
    //   type: "input" (default) or "temp"
    // When `file` is a Blob (paste path), we need to give it a name.
    if (file instanceof Blob && !(file instanceof File) && filenameHint) {
      form.append("image", file, filenameHint);
    } else if (file instanceof File && filenameHint) {
      // Rename to filenameHint
      form.append("image", new File([file], filenameHint, { type: file.type }));
    } else {
      form.append("image", file);
    }

    const resp = await fetch("/upload/image", { method: "POST", body: form });
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw new Error(`Upload failed (${resp.status}): ${text || resp.statusText}`);
    }
    const json = await resp.json();
    const saved = json?.name;
    if (!saved) throw new Error("Upload succeeded but response had no filename");

    // Route through setSelectedImage so we hit ALL the same side effects as
    // dropdown/arrow picks (cache, preview, label refresh, dirty canvas).
    const imageWidget = node._pixLiImageWidget || (node.widgets || []).find((w) => w.name === "image");
    if (imageWidget) {
      if (!node._pixLiImageWidget) node._pixLiImageWidget = imageWidget;
      setSelectedImage(node, saved);
    }
    return saved;
  } finally {
    setNodeBusy(node, false);
  }
}

// Opens a hidden <input type="file"> picker; on selection, uploads the file.
export function pickAndUploadFile(node) {
  return new Promise((resolve, reject) => {
    const inp = document.createElement("input");
    inp.type = "file";
    inp.accept = "image/*";
    inp.style.display = "none";
    inp.addEventListener("change", async () => {
      const file = inp.files?.[0];
      if (!file) { inp.remove(); resolve(null); return; }
      try {
        const saved = await uploadImageToInput(node, file);
        resolve(saved);
      } catch (e) {
        reject(e);
      } finally {
        inp.remove();
      }
    });
    document.body.appendChild(inp);
    inp.click();
  });
}

const LOAD_IMAGE_CLASSES = new Set(["PixaromaLoadImage", "PixaromaLoadImageMini"]);

function isLoadImageNode(n, comfyClass = null) {
  if (!n) return false;
  const cls = n.comfyClass || n.type;
  if (comfyClass) return cls === comfyClass;
  return LOAD_IMAGE_CLASSES.has(cls);
}

function selectedNodeList(canvas) {
  const sel = canvas?.selected_nodes;
  if (!sel) return [];
  if (Array.isArray(sel)) return sel;
  if (typeof sel.values === "function") return Array.from(sel.values());
  if (typeof sel === "object") return Object.values(sel);
  return [];
}

// Same selection scan Crop uses. onSelected is not reliable in Nodes 2.0 /
// Vue, so Ctrl+V was a no-op even with an image on the clipboard.
export function findActiveLoadImageNode(comfyClass = null) {
  const match = (n) => isLoadImageNode(n, comfyClass);
  const c = app?.canvas;
  if (c) {
    const hit = selectedNodeList(c).find(match);
    if (hit) return hit;
    if (match(c.current_node)) return c.current_node;
    if (match(c.node_over)) return c.node_over;
  }
  for (const n of app?.graph?._nodes || []) {
    if (match(n) && (n.is_selected || n.flags?.is_selected)) return n;
  }
  return null;
}

function fileFromDataUrl(src) {
  const m = String(src || "").match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
  if (!m) return null;
  try {
    const mime = m[1];
    const bin = atob(m[2]);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    let ext = (mime.split("/")[1] || "png").split("+")[0];
    if (ext === "jpeg") ext = "jpg";
    return new File([arr], `pasted_${Date.now()}.${ext}`, { type: mime });
  } catch {
    return null;
  }
}

// Pull an image File out of a paste event. This is the path that actually
// works: Firefox, Safari, and http:// LAN addresses (ComfyUI's usual setup)
// do not expose navigator.clipboard.read(), but the paste event still carries
// the bitmap in clipboardData.items / .files. Crop and Inpaint Crop already
// paste this way.
export function imageFileFromClipboardData(data) {
  if (!data) return null;
  const files = data.files;
  if (files?.length) {
    for (const f of files) {
      if (f?.type?.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp|webp)$/i.test(f.name || "")) return f;
    }
  }
  const items = data.items;
  if (items) {
    for (const item of items) {
      if (item?.type?.startsWith("image/") || (item.kind === "file" && item.type === "")) {
        const f = item.getAsFile?.();
        if (f && (f.type?.startsWith("image/") || !item.type)) return f;
      }
    }
  }
  const html = data.getData?.("text/html") || "";
  const imgSrc = html.match(/<img[^>]+src=["']([^"']+)["']/i)?.[1];
  if (imgSrc?.startsWith("data:image/")) return fileFromDataUrl(imgSrc);
  return null;
}

function uploadPastedBlob(node, blob, mimeType = "") {
  const mime = mimeType || blob.type || "image/png";
  let ext = (mime.split("/")[1] || "png").split("+")[0] || "png";
  if (ext === "jpeg") ext = "jpg";
  const name = `pasted_${Date.now()}.${ext}`;
  return uploadImageToInput(node, blob, name);
}

// Upload a clipboard image as pasted_<ts>.png.
// Prefer `clipboardData` from a real paste event (Ctrl+V). The async Clipboard
// API is only a fallback for the Mini node's Paste *button*, which has no event.
export async function pasteFromClipboard(node, clipboardData = null) {
  setNodeBusy(node, true, "Pasting…");
  try {
    const fromEvent = imageFileFromClipboardData(clipboardData);
    if (fromEvent) return await uploadPastedBlob(node, fromEvent);

    if (navigator.clipboard?.read) {
      try {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          for (const type of item.types) {
            if (type.startsWith("image/")) {
              const blob = await item.getType(type);
              return await uploadPastedBlob(node, blob, type);
            }
          }
        }
        return null; // clipboard readable, but no image on it
      } catch (err) {
        const msg = String(err?.message || err);
        throw new Error(`Could not read the clipboard (${msg}). Click the node and press Ctrl+V.`);
      }
    }
    throw new Error("Click the node and press Ctrl+V to paste. This browser can't read the clipboard from a button.");
  } finally {
    setNodeBusy(node, false);
  }
}

async function applyPastedImage(node, clipboardData) {
  if (!node) return null;
  node._pixLiFitPending = true;
  const saved = await pasteFromClipboard(node, clipboardData);
  node._pixLiOnPasted?.(saved);
  return saved;
}

function shouldIgnorePasteTarget(t) {
  const tag = (t?.tagName || "").toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || !!t?.isContentEditable;
}

let _sharedPasteInstalled = false;

// One capture-phase listener for Load Image AND Load Image Mini. Installed
// from either extension; a second call is a no-op.
export function installSharedLoadImagePaste() {
  if (_sharedPasteInstalled) return;
  _sharedPasteInstalled = true;
  window.addEventListener("paste", async (e) => {
    if (shouldIgnorePasteTarget(e.target)) return;
    if (!imageFileFromClipboardData(e.clipboardData)) return;
    const node = findActiveLoadImageNode();
    if (!node) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const idsBefore = new Set((app.graph?._nodes || []).map((n) => n.id));
    try {
      await applyPastedImage(node, e.clipboardData);
    } catch (err) {
      console.error("[PixaromaLoadImage] paste failed", err);
    }
    sweepComfyAutoPastedLoadImage(idsBefore);
  }, true);
}

// When the user clicks the node body (Vue often never fires onSelected),
// Ctrl+V still lands on this widget. Focus the root so the paste event has a
// target inside the node even if canvas selection is empty.
export function bindNodeImagePaste(root, node) {
  if (!root || root._pixLiPasteBound) return;
  root._pixLiPasteBound = true;
  root.tabIndex = 0;
  root.addEventListener("pointerdown", () => {
    try { root.focus({ preventScroll: true }); } catch { try { root.focus(); } catch {} }
  });
  root.addEventListener("paste", async (e) => {
    if (shouldIgnorePasteTarget(e.target) && e.target !== root) return;
    if (!imageFileFromClipboardData(e.clipboardData)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const idsBefore = new Set((app.graph?._nodes || []).map((n) => n.id));
    try {
      await applyPastedImage(node, e.clipboardData);
    } catch (err) {
      console.error("[PixaromaLoadImage] paste failed", err);
    }
    sweepComfyAutoPastedLoadImage(idsBefore);
  });
}

// ComfyUI's own paste handler may still spawn a native LoadImage named
// pasted/... from the same Ctrl+V. Crop/Inpaint sweep those extras; we do
// the same so a paste onto our node doesn't also drop a stray loader.
export function sweepComfyAutoPastedLoadImage(idsBefore) {
  setTimeout(() => {
    try {
      for (const n of app.graph?._nodes || []) {
        if (idsBefore.has(n.id)) continue;
        if (n.comfyClass !== "LoadImage" && n.type !== "LoadImage") continue;
        const w = (n.widgets || []).find((x) => x.name === "image");
        if (typeof w?.value === "string" && w.value.startsWith("pasted/")) {
          try { app.graph.remove(n); } catch {}
        }
      }
    } catch (e) {
      console.warn("[PixaromaLoadImage] could not remove auto-pasted LoadImage", e);
    }
  }, 50);
}
