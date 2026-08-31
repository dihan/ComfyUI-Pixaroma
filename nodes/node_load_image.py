"""Load Image Pixaroma — native LoadImage parity + inline resize.

Architecture mirrors Resolution Pixaroma (hidden input + graphToPrompt
injection of state JSON from node.properties). See CLAUDE.md
'Load Image Pixaroma Patterns' for the full design.

The resize engine lives in nodes/_resize_helpers.py (shared with Image Resize
Pixaroma) so the two nodes can never drift apart.
"""

import hashlib
import json
import os

import numpy as np
import torch
from PIL import Image, ImageOps, ImageSequence

import folder_paths
import node_helpers

from ._path_guard import is_path_under


def list_image_relpaths(kind: str = "input", newest_first: bool = False, limit=None):
    """Relative image paths under ComfyUI's input/ or output/ folder.

    Paths use forward slashes so folder_paths.get_annotated_filepath and the
    /view route can split subfolder + filename. Output is newest-first from
    the output root only (matches Comfy's /internal/files/output) so a
    refresh after a run lands on the image just written without walking every
    historical subfolder.
    """
    if kind == "output":
        root = folder_paths.get_output_directory()
    else:
        root = folder_paths.get_input_directory()
    files = []
    if os.path.isdir(root):
        if newest_first:
            entries = []
            with os.scandir(root) as it:
                for entry in it:
                    if entry.is_file() and not entry.name.startswith("."):
                        entries.append(entry)
            def _mtime(entry):
                try:
                    return entry.stat(follow_symlinks=False).st_mtime
                except OSError:
                    return 0
            entries.sort(key=lambda e: -_mtime(e))
            files = [e.name.replace("\\", "/") for e in entries]
        else:
            for walk_root, _dirs, fnames in os.walk(root):
                rel_root = os.path.relpath(walk_root, root)
                for fname in fnames:
                    rel = fname if rel_root == "." else os.path.join(rel_root, fname)
                    files.append(rel.replace("\\", "/"))
            files.sort()
    files = list(folder_paths.filter_files_content_types(files, ["image"]))
    if limit:
        files = files[:limit]
    return files


def list_folder_listing(kind: str = "output", subfolder: str = "", limit=400):
    """Images in one directory plus every subfolder under the kind root.

    Files are scandir of `subfolder` only (newest first) so a large output tree
    cannot freeze the picker. `folders` walks directories only — no image stats —
    so the Output sidebar can list every output folder without an All option.
    """
    root = (
        folder_paths.get_output_directory()
        if kind == "output"
        else folder_paths.get_input_directory()
    )
    root_real = os.path.realpath(root)
    sub = str(subfolder or "").replace("\\", "/").strip("/")
    if any(part == ".." for part in sub.split("/")):
        return [], []
    target = os.path.realpath(os.path.join(root_real, sub)) if sub else root_real
    if target != root_real and not is_path_under(target, root_real):
        return [], []

    folders = []
    if os.path.isdir(root_real):
        for walk_root, dirs, _fnames in os.walk(root_real):
            dirs[:] = sorted(d for d in dirs if not d.startswith("."))
            rel = os.path.relpath(walk_root, root_real)
            if rel != ".":
                folders.append(rel.replace("\\", "/"))
            if len(folders) >= 500:
                break
        folders.sort(key=str.lower)

    files = []
    if os.path.isdir(target):
        entries = []
        with os.scandir(target) as it:
            for entry in it:
                if entry.name.startswith("."):
                    continue
                try:
                    if entry.is_file(follow_symlinks=False):
                        entries.append(entry)
                except OSError:
                    continue
        def _mtime(entry):
            try:
                return entry.stat(follow_symlinks=False).st_mtime
            except OSError:
                return 0
        entries.sort(key=lambda e: -_mtime(e))
        for e in entries:
            rel = f"{sub}/{e.name}" if sub else e.name
            files.append(rel.replace("\\", "/"))
    files = list(folder_paths.filter_files_content_types(files, ["image"]))
    if limit:
        files = files[:limit]
    return files, folders


DEFAULT_STATE = {
    "version": 1,
    "mode": "off",
    "max_mp": 1.0,
    "longest_side": 1024,
    "scale_factor": 1.0,
    "fit_w": 1024, "fit_h": 1024,
    "cover_w": 1024, "cover_h": 1024,
    "ratio_preset": "1:1",
    "ratio_w": 1, "ratio_h": 1,
    "ratio_action": "crop",
    "pad_color": "#808080",
    "pad_top": 0, "pad_bottom": 0, "pad_left": 0, "pad_right": 0,
    "crop_anchor": "center", "crop_scale": True,
    "snap": 0,
    "resample": "auto",
    "allow_upscale": True,
}


def _parse_state(state_json: str) -> dict:
    """Parse the hidden LoadImagePixState JSON. Falls back to DEFAULT_STATE
    on any parse error (CLAUDE.md Vue Compat #9 — state may be missing or
    malformed in subgraph / partial-prompt cases)."""
    if not state_json:
        return dict(DEFAULT_STATE)
    try:
        parsed = json.loads(state_json)
        merged = dict(DEFAULT_STATE)
        merged.update({k: v for k, v in parsed.items() if k in DEFAULT_STATE})
        return merged
    except Exception:
        print("[PixaromaLoadImage] Malformed state JSON, using defaults")
        return dict(DEFAULT_STATE)


def _parse_orig_name(state_json: str) -> str:
    """Read the original (non-clipspace) filename the frontend injects at
    submission time (issue #51). Parsed separately from _parse_state because
    that helper filters keys down to DEFAULT_STATE and would drop orig_name.
    Returns "" when absent or malformed."""
    if not state_json:
        return ""
    try:
        v = json.loads(state_json).get("orig_name")
        return v if isinstance(v, str) else ""
    except Exception:
        return ""


# ── Node class ───────────────────────────────────────────────────────────────


class PixaromaLoadImage:
    DESCRIPTION = (
        "Load Image Pixaroma - native LoadImage parity (upload, drag-drop, "
        "paste, multi-frame, alpha to mask) plus inline resize: max "
        "megapixels, longest side, scale by, fit inside, crop to fill, "
        "match aspect ratio. Snap chips, resample picker, upscale guard. "
        "Outputs: image, mask, width, height, filename, original_width, "
        "original_height. Switch the node to Output to pick a file from "
        "ComfyUI's output folder (refresh after a run to grab the latest).\n\n"
        "Eliminates the need for downstream Get Image Size + Image Scale + "
        "Image Resize chains in most workflows."
    )

    @classmethod
    def INPUT_TYPES(cls):
        # Walk input/ recursively so subfolders are visible in the dropdown.
        # Native ComfyUI's LoadImage uses os.listdir (root only), which means
        # files inside e.g. input/Studio1/ never appear. Users on shared input
        # folders accumulate subfolders fast, so recursive listing is the
        # expected behaviour. Paths are reported relative to input/, with
        # forward slashes, matching what folder_paths.get_annotated_filepath
        # expects on the read side.
        files = list_image_relpaths("input")
        # Output files are listed live by the frontend via /pixaroma/api/load_image/files
        # (they change every run). They appear in the combo as "name [output]" so
        # get_annotated_filepath reads them from output/ rather than input/.
        return {
            "required": {
                "image": (files, {"image_upload": True, "tooltip": "The image to load. Use Input for ComfyUI's input folder, or switch to Output to pick a generated image. Upload, drag, paste, or pick from the dropdown."}),
            },
            "hidden": {
                "LoadImagePixState": (
                    "STRING",
                    {"default": json.dumps(DEFAULT_STATE)},
                ),
            },
        }

    CATEGORY = "👑 Pixaroma/🖼️ Image"
    RETURN_TYPES = ("IMAGE", "MASK", "INT", "INT", "STRING", "INT", "INT")
    RETURN_NAMES = (
        "image", "mask", "width", "height",
        "filename", "original_width", "original_height",
    )
    OUTPUT_TOOLTIPS = (
        "The loaded image, after any resize.",
        "The image's mask, from its alpha channel (blank if it has none).",
        "Output width in pixels, after any resize.",
        "Output height in pixels, after any resize.",
        "The image's filename.",
        "Width of the original image, before any resize.",
        "Height of the original image, before any resize.",
    )
    FUNCTION = "load_image"

    def load_image(self, image: str, LoadImagePixState: str = ""):
        image_path = folder_paths.get_annotated_filepath(image)
        img = node_helpers.pillow(Image.open, image_path)

        output_images = []
        output_masks = []
        orig_w = orig_h = None
        final_w = final_h = None

        # Match native LoadImage's tensor dtype so fp16 / bf16 pipelines
        # don't need an extra cast downstream. Fall back to float32 if the
        # comfy import isn't available (unit-test or non-Comfy runtime).
        try:
            import comfy.model_management as _mm
            tensor_dtype = _mm.intermediate_dtype()
        except Exception:
            tensor_dtype = torch.float32

        state = _parse_state(LoadImagePixState)

        # Filename output (issue #51): when the Mask Editor / Copy-Paste
        # Clipspace swaps in a clipspace copy, the loaded path is an
        # auto-generated "clipspace-mask-NNNN.png". The frontend passes the
        # original (non-clipspace) name in orig_name so we report THAT instead,
        # keeping the Filename output stable across masking. Falls back to the
        # actual loaded file's name for normal picks (and for reloaded saved
        # workflows where the original name was never stored).
        orig_name = _parse_orig_name(LoadImagePixState)
        is_clipspace = "clipspace" in image.replace("\\", "/").lower()
        if is_clipspace and orig_name:
            # Normalize Windows separators so a "Studio1\cat.png" orig_name
            # strips the subfolder on a POSIX server too (combo values use "/",
            # so this is belt-and-braces).
            basename = os.path.splitext(os.path.basename(orig_name.replace("\\", "/")))[0]
        else:
            basename = os.path.splitext(os.path.basename(image_path))[0]

        for frame in ImageSequence.Iterator(img):
            frame = node_helpers.pillow(ImageOps.exif_transpose, frame)
            if frame.mode == "I":
                frame = frame.point(lambda px: px * (1 / 255))
            elif frame.mode in _I16_MODES:
                frame = frame.convert("I").point(lambda px: px * (1 / 257))
            rgb = frame.convert("RGB")

            if orig_w is None:
                orig_w, orig_h = rgb.size
            if rgb.size != (orig_w, orig_h):
                continue

            # Build the PIL mask (1 - alpha, or zeros if none).
            if "A" in frame.getbands():
                alpha = np.array(frame.getchannel("A")).astype(np.float32) / 255.0
                mask_pil = Image.fromarray(
                    ((1.0 - alpha) * 255).astype(np.uint8), mode="L"
                )
            elif frame.mode == "P" and "transparency" in frame.info:
                alpha = np.array(
                    frame.convert("RGBA").getchannel("A")
                ).astype(np.float32) / 255.0
                mask_pil = Image.fromarray(
                    ((1.0 - alpha) * 255).astype(np.uint8), mode="L"
                )
            else:
                mask_pil = Image.new("L", rgb.size, 0)

            # Apply resize (Off-mode passthrough until modes fill in).
            rgb_resized, mask_resized, frame_w, frame_h = _resize_frame(
                rgb, mask_pil, state, orig_w, orig_h,
            )
            final_w, final_h = frame_w, frame_h

            arr = np.array(rgb_resized).astype(np.float32) / 255.0
            tensor = torch.from_numpy(arr)[None,].to(dtype=tensor_dtype)
            mask_arr = np.array(mask_resized).astype(np.float32) / 255.0
            mask_tensor = torch.from_numpy(mask_arr).unsqueeze(0).to(dtype=tensor_dtype)

            output_images.append(tensor)
            output_masks.append(mask_tensor)

            if img.format == "MPO":
                break  # native LoadImage same: only first frame for MPO

        if len(output_images) == 0:
            # Defensive — never happens for valid PIL images but keeps tensor
            # shapes consistent if we ever hit a pathological file.
            zeros = torch.zeros((1, 64, 64, 3), dtype=tensor_dtype)
            zeros_mask = torch.zeros((1, 64, 64), dtype=tensor_dtype)
            return (zeros, zeros_mask, 64, 64, basename, 64, 64)

        if len(output_images) > 1:
            out_img = torch.cat(output_images, dim=0)
            out_mask = torch.cat(output_masks, dim=0)
        else:
            out_img = output_images[0]
            out_mask = output_masks[0]

        # `final_w` / `final_h` are set by the last frame's resize call. All
        # frames must produce the same dims by construction (same input dims +
        # same state), so this is safe.
        if final_w is None:
            final_w, final_h = orig_w, orig_h

        return (out_img, out_mask, final_w, final_h, basename, orig_w, orig_h)

    @classmethod
    def IS_CHANGED(cls, image, LoadImagePixState=""):
        image_path = folder_paths.get_annotated_filepath(image)
        m = hashlib.sha256()
        with open(image_path, "rb") as f:
            m.update(f.read())
        m.update((LoadImagePixState or "").encode("utf-8"))
        return m.hexdigest()

    @classmethod
    def VALIDATE_INPUTS(cls, image, LoadImagePixState=""):
        if not folder_paths.exists_annotated_filepath(image):
            return f"Invalid image file: {image}"
        return True


NODE_CLASS_MAPPINGS = {"PixaromaLoadImage": PixaromaLoadImage}
NODE_DISPLAY_NAME_MAPPINGS = {"PixaromaLoadImage": "Load Image Pixaroma"}
