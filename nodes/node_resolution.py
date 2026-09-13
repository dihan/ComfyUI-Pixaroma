"""Resolution Pixaroma — outputs width + height ints chosen via the JS UI."""

import json

DEFAULT_STATE = {
    "mode": "preset",
    "ratio": "1:1",
    "w": 1024,
    "h": 1024,
    "custom_w": 1024,
    "custom_h": 1024,
    # Custom Ratio mode — kept in sync with DEFAULT_STATE in
    # js/resolution/index.js (CLAUDE.md Pattern #3).
    "custom_ratio_w": 4,
    "custom_ratio_h": 3,
    # 0 = Off; else 8 / 16 / 32 / 64. Same set as Sizes Pixaroma.
    # JS already writes snapped w/h; Python re-applies defensively for
    # API prompts built without the frontend.
    "snap": 16,
}

SNAP_OPTIONS = (0, 8, 16, 32, 64)


def _clamp(n: int, lo: int, hi: int) -> int:
    return max(lo, min(hi, n))


def _snap(n: int, step: int) -> int:
    """Round to a multiple of step. Matches JS Math.round (halves away from 0
    for positive dims) — Python's built-in round() uses banker's rounding and
    would disagree with the frontend on values like 720 with step 32."""
    if not step:
        return int(n)
    # Positive-only path (dims are clamped to >= 64 before/after).
    return int((int(n) + step // 2) // step * step)


def _snap_step(state) -> int:
    try:
        s = int(state.get("snap", 16))
    except (TypeError, ValueError):
        return 16
    return s if s in SNAP_OPTIONS else 16


class PixaromaResolution:
    DESCRIPTION = (
        "Resolution Pixaroma - a one-click resolution picker. The on-node UI "
        "shows a 3x3 ratio chip grid (1:1, 16:9, 9:16, 2:1, 3:2, 2:3, 4:3, 3:4, "
        "4:5) with the 8 most-popular sizes for each ratio. Covers SDXL, AI "
        "video, and social-media-ready dimensions. Click a chip, click a size, "
        "done.\n\n"
        "Custom Ratio mode lets you type any W:H (21:9, 16:10, anything) and "
        "get auto-computed AI-friendly sizes. Custom Resolution mode lets you "
        "type exact dimensions; math expressions like '1024+128' or '512*2' "
        "work in the W / H fields.\n\n"
        "Snap (Off / 8 / 16 / 32 / 64) rounds width and height to a multiple "
        "that VAE encoders prefer — same control as Sizes Pixaroma. It applies "
        "to preset catalogue sizes as well as Custom modes (e.g. 720×1280 with "
        "snap 32 becomes 736×1280). Default is 16; pick 32 when a model also "
        "patchifies by 2 after a /16 VAE.\n\n"
        "Outputs width and height as INT. State saves and restores with the "
        "workflow.\n\n"
        "All UI lives on the JS side; the only Python input is a hidden "
        "serialized state string that gets injected at execution time."
    )

    @classmethod
    def INPUT_TYPES(cls):
        # ResolutionState is `hidden`, NOT `required`. Hidden inputs do NOT
        # produce a widget OR an input slot in the Vue frontend (the auto-
        # created input dot for required STRING widgets is what the original
        # implementation had to fight against). The JS frontend stores state
        # in node.properties.resolutionState and injects it into the API
        # prompt at execution time via app.graphToPrompt.
        return {
            "required": {},
            "hidden": {
                "ResolutionState": (
                    "STRING",
                    {"default": json.dumps(DEFAULT_STATE)},
                ),
            },
        }

    RETURN_TYPES = ("INT", "INT")
    RETURN_NAMES = ("width", "height")
    OUTPUT_TOOLTIPS = ("The chosen width in pixels.", "The chosen height in pixels.")
    FUNCTION = "get_resolution"
    CATEGORY = "👑 Pixaroma/🔢 Values"

    def get_resolution(self, ResolutionState: str):
        try:
            state = json.loads(ResolutionState)
            w = int(state.get("w", 1024))
            h = int(state.get("h", 1024))
            step = _snap_step(state)
            w, h = _snap(w, step), _snap(h, step)
        except Exception:
            print("[PixaromaResolution] Malformed state, falling back to 1024x1024")
            w, h = 1024, 1024
        w = _clamp(w, 64, 16384)
        h = _clamp(h, 64, 16384)
        return (w, h)


NODE_CLASS_MAPPINGS = {"PixaromaResolution": PixaromaResolution}
NODE_DISPLAY_NAME_MAPPINGS = {"PixaromaResolution": "Resolution Pixaroma"}
