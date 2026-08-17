"""
track-from-image.py — trace a track-map image (local file or URL) and fit
delta-v-racing pieces to it, producing JSON importable via the editor's
hidden Ctrl+Shift+J dialog (see TrackEditor.ts).

Not part of the game build — a standalone dev utility. Requires Pillow in
addition to the stdlib:

    python3 -m pip install pillow

HOW TO USE:
    python3 tools/track-from-image.py <path-or-url> [options]

The image should be a track map with the racing line drawn as a single solid
color (any color) on a lighter background — the kind of top-down circuit
diagram found on motorsport sites. The line's on-screen width is measured
and used to compute the scale factor to the game's 106px corridor width, so
the rest of the layout (corner radii, straight lengths) comes out at the
correct *relative* scale automatically.

Pipeline: load image -> trace centerline (connected-component mask + ridge
walk) -> classify into straight runs / corner zones by curvature -> snap
corner angles to the game's 15-degree piece catalog and straight lengths to
its 30px grid -> solve straight lengths so the loop closes -> emit
TrackPayload JSON (pieces + start/finish/checkpoint markers) -> render a
preview PNG overlaying the fitted pieces on the traced reference line.

FINDING A GOOD --start-point:
The car's start position and the finish gate are placed on the straight
nearest to a reference point on the source image. By default this is just
wherever the tracer happens to begin (arbitrary — usually not the real
start/finish straight). For a specific start/finish line, open the image in
tools/pixel-picker.py, click that point, and pass its printed (x, y) as
--start-point "x,y" (full-resolution *original* image pixel coordinates,
before any --downsample).

LIMITS WORTH KNOWING:
- TrackEditor.ts caps a track at 120 pieces (MAX_PIECES) and 20 checkpoints
  (MAX_CHECKPOINTS). Large/detailed circuits can exceed 120 — this tool
  still emits the full fit and prints a warning rather than failing, since
  the editor's own undo-capable import will tell you immediately if it's a
  problem, and it's your call whether to hand-trim afterward.
- The client renders the whole track onto one canvas sized to its bounding
  box (see TrackCanvasRenderer.ts); iOS WebKit caps canvas area around
  ~16.7 megapixels. This tool estimates that area and warns if it's close.
"""

from __future__ import annotations

import argparse
import io
import json
import math
import sys
import urllib.error
import urllib.request
from collections import deque
from pathlib import Path

from PIL import Image, ImageDraw

# ── Game constants, ported from src/client/track/TrackGeometry.ts ────────────
# Keep these in sync with the TS source if the game's piece catalog changes.
HALF_TRACK = 53
CORRIDOR = HALF_TRACK * 2  # 106 — wall centreline to wall centreline
STRAIGHT_LEN = {25: 30, 50: 60, 75: 90, 100: 120}
CORNER_RADII = {"corner": 60, "big_corner": 180, "huge_corner": 540}  # clR
CORNER_OUTER_R = {"corner": 113, "big_corner": 233, "huge_corner": 593}
CORNER_INNER_R = {"corner": 7, "big_corner": 127, "huge_corner": 487}
CORNER_ANGLES = (15, 30, 45, 60, 75, 90)
MAX_PIECES = 120           # TrackEditor.ts MAX_PIECES
CANVAS_PAD = 28             # TrackCanvasRenderer.ts PAD
IOS_CANVAS_LIMIT_PX = 16_777_216  # ~16.7 MP, a commonly-cited iOS WebKit canvas-area cap

FETCH_HEADERS = {"User-Agent": "Mozilla/5.0 (track-from-image.py)"}


# ── Connector / piece-chaining math, ported from TrackLayout.ts ──────────────
# This mirrors connectors()/buildTrack() exactly so emitted x/y/rotation
# values match what the editor itself computes when chaining the same
# sequence of pieces.

def rotate_cw(x: float, y: float, deg: float) -> tuple[float, float]:
    r = math.radians(deg)
    c, s = math.cos(r), math.sin(r)
    return (x * c - y * s, x * s + y * c)


def connectors(piece: dict) -> dict:
    if piece["type"] == "straight":
        half = STRAIGHT_LEN[piece["size"]] / 2
        return {"entryX": 0, "entryY": -half, "entryH": 180,
                "exitX": 0, "exitY": half, "exitH": 180}
    flip = piece.get("flip", False)
    th_d = piece["angle"]
    th_r = math.radians(th_d)
    cl_r = CORNER_RADII[piece["type"]]
    sign = 1 if flip else -1
    return {
        "entryX": sign * cl_r, "entryY": 0, "entryH": 0,
        "exitX": sign * cl_r * math.cos(th_r), "exitY": -cl_r * math.sin(th_r),
        "exitH": (360 - th_d) if flip else th_d,
    }


def chain_piece(cursor: tuple[float, float, float], piece: dict):
    """cursor: (x, y, heading). Returns (placed_piece_dict, new_cursor)."""
    cx, cy, ch = cursor
    c = connectors(piece)
    rot = ((ch - c["entryH"]) % 360 + 360) % 360
    rex, rey = rotate_cw(c["entryX"], c["entryY"], rot)
    ox, oy = cx - rex, cy - rey
    rxx, rxy = rotate_cw(c["exitX"], c["exitY"], rot)
    ncx, ncy = ox + rxx, oy + rxy
    nch = ((c["exitH"] + rot) % 360 + 360) % 360
    placed = dict(piece)
    placed.update({"x": ox, "y": oy, "rotation": rot})
    return placed, (ncx, ncy, nch)


def chain_pose_only(cursor, pieces):
    for p in pieces:
        _, cursor = chain_piece(cursor, p)
    return cursor


def heading_dir(h: float) -> tuple[float, float]:
    r = math.radians(h)
    return (math.sin(r), -math.cos(r))


def piece_center_path(cursor, piece: dict, samples: int = 7):
    """Centerline sample points travelling this piece from cursor pose."""
    cx, cy, ch = cursor
    pts = []
    if piece["type"] == "straight":
        length = STRAIGHT_LEN[piece["size"]]
        dx, dy = heading_dir(ch)
        for i in range(1, samples + 1):
            t = length * i / samples
            pts.append((cx + dx * t, cy + dy * t))
        return pts
    for i in range(1, samples + 1):
        part = dict(piece)
        part["angle"] = piece["angle"] * i / samples
        _, (ex, ey, _eh) = chain_piece((cx, cy, ch), part)
        pts.append((ex, ey))
    return pts


def sdiff(a: float, b: float) -> float:
    """Signed smallest-magnitude angle a-b, in degrees."""
    return (a - b + 180) % 360 - 180


def straights_for(length: float) -> list[dict]:
    """Greedy-decompose a (already ~30px-quantized) length into straight pieces."""
    out = []
    rem = max(0, round(length / 30) * 30)
    for size in (100, 75, 50, 25):
        piece_len = STRAIGHT_LEN[size]
        while rem >= piece_len:
            out.append({"type": "straight", "size": size, "walls": "both"})
            rem -= piece_len
    return out


# ── Image loading ─────────────────────────────────────────────────────────────

def load_image(source: str, log=print) -> Image.Image:
    """Local path or URL. For URLs, retries via the Wayback Machine if the
    direct fetch returns something that isn't a decodable image (some hosts
    serve an interstitial/JS challenge page to non-browser clients)."""
    if source.startswith("http://") or source.startswith("https://"):
        try:
            data = _fetch_url(source)
            return Image.open(io.BytesIO(data))
        except Exception as direct_err:  # noqa: BLE001
            log(f"direct fetch failed ({direct_err}); trying Wayback Machine...")
            data = _fetch_via_wayback(source)
            return Image.open(io.BytesIO(data))
    return Image.open(source)


def _fetch_url(url: str) -> bytes:
    req = urllib.request.Request(url, headers=FETCH_HEADERS)
    with urllib.request.urlopen(req, timeout=20) as resp:
        data = resp.read()
    # A blocked/challenge response is usually HTML, not image bytes.
    Image.open(io.BytesIO(data)).verify()
    return data


def _fetch_via_wayback(url: str) -> bytes:
    api = f"http://archive.org/wayback/available?url={urllib.request.quote(url, safe='')}"
    with urllib.request.urlopen(api, timeout=20) as resp:
        info = json.loads(resp.read())
    snap = info.get("archived_snapshots", {}).get("closest")
    if not snap or not snap.get("available"):
        raise RuntimeError("no Wayback Machine snapshot available for this URL")
    ts = snap["timestamp"]
    # "if_" = identical, unmodified capture (skips Wayback's UI chrome/rewriting).
    raw_url = f"http://web.archive.org/web/{ts}if_/{url}"
    req = urllib.request.Request(raw_url, headers=FETCH_HEADERS)
    with urllib.request.urlopen(req, timeout=20) as resp:
        return resp.read()


# ── Centerline tracing ────────────────────────────────────────────────────────

def trace_centerline(
    image: Image.Image, downsample: int = 2, dark_threshold: int = 90, log=print,
) -> tuple[list[tuple[float, float]], float]:
    """Trace the largest dark connected shape's centerline via ridge-walking.

    Returns (points_fullres, measured_line_width_fullres). Point order runs
    around the loop starting from an arbitrary point (whichever solid pixel
    the raster scan finds first) — reorder afterward if you need it rooted
    at a specific location (see --start-point in main()).
    """
    if image.mode in ("RGBA", "LA") or (image.mode == "P" and "transparency" in image.info):
        rgba = image.convert("RGBA")
        bg = Image.new("RGB", rgba.size, (255, 255, 255))
        bg.paste(rgba, mask=rgba.split()[3])
    else:
        bg = image.convert("RGB")

    small = bg.resize((max(1, bg.width // downsample), max(1, bg.height // downsample)), Image.BILINEAR)
    w, h = small.size
    px = small.load()

    mask = bytearray(w * h)
    for y in range(h):
        base = y * w
        for x in range(w):
            r, g, b = px[x, y]
            if r < dark_threshold and g < dark_threshold and b < dark_threshold:
                mask[base + x] = 1

    # Largest connected component = the track line (text labels are smaller,
    # separate blobs). Assumes the line is drawn as one continuous stroke.
    comp = [0] * (w * h)
    comp_id = 0
    best_id, best_size = 0, 0
    for start in range(w * h):
        if mask[start] and not comp[start]:
            comp_id += 1
            size = 0
            q = deque([start])
            comp[start] = comp_id
            while q:
                i = q.popleft()
                size += 1
                x, y = i % w, i // w
                for dx in (-1, 0, 1):
                    for dy in (-1, 0, 1):
                        nx, ny = x + dx, y + dy
                        if 0 <= nx < w and 0 <= ny < h:
                            j = ny * w + nx
                            if mask[j] and not comp[j]:
                                comp[j] = comp_id
                                q.append(j)
            if size > best_size:
                best_size, best_id = size, comp_id
    log(f"trace: {comp_id} dark component(s), largest {best_size}px (of {w * h})")
    if best_id == 0:
        raise RuntimeError(
            "no dark shape found — try a lower --dark-threshold, or check the "
            "image actually loaded (not a blocked/placeholder page)"
        )

    def on_line(x, y):
        if 0 <= x < w and 0 <= y < h:
            return comp[int(y) * w + int(x)] == best_id
        return False

    def halfwidth(cx, cy, nx, ny, limit=80):
        d = 0.0
        while d < limit and on_line(cx + nx * d, cy + ny * d):
            d += 0.5
        return d

    def recenter(cx, cy, heading):
        nx, ny = -math.sin(heading), math.cos(heading)
        d1 = halfwidth(cx, cy, nx, ny)
        d2 = halfwidth(cx, cy, -nx, -ny)
        off = (d1 - d2) / 2
        return cx + nx * off, cy + ny * off, d1 + d2

    def local_tangent(cx, cy):
        best_a, best_len = 0.0, -1.0
        for k in range(36):
            a = k * math.pi / 36
            dx, dy = math.cos(a), math.sin(a)
            length = halfwidth(cx, cy, dx, dy) + halfwidth(cx, cy, -dx, -dy)
            if length > best_len:
                best_len, best_a = length, a
        return best_a

    def walk(start_pt, step=6.0, limit=20000):
        """One ridge-walk attempt from start_pt. Returns (pts, widths, closed)."""
        ang = local_tangent(*start_pt)
        cx, cy, _w0 = recenter(start_pt[0], start_pt[1], ang)
        pts: list[tuple[float, float]] = []
        widths: list[float] = []
        heading = ang
        closed = False
        for step_i in range(limit):
            tx, ty = math.cos(heading), math.sin(heading)
            nxx, nyy = cx + tx * step, cy + ty * step
            nx, ny = -ty, tx
            d1 = halfwidth(nxx, nyy, nx, ny)
            d2 = halfwidth(nxx, nyy, -nx, -ny)
            if d1 + d2 < 2:
                # Gap (e.g. a graphic overprints the line) — probe ahead for
                # where a solid cross-section resumes.
                jumped = False
                probe = step
                while probe < 70:
                    probe += 2
                    jx, jy = cx + tx * probe, cy + ty * probe
                    e1 = halfwidth(jx, jy, nx, ny)
                    e2 = halfwidth(jx, jy, -nx, -ny)
                    if e1 + e2 > 12:
                        nxx, nyy, d1, d2, jumped = jx, jy, e1, e2, True
                        break
                if not jumped:
                    break
            off = (d1 - d2) / 2
            nxx += nx * off
            nyy += ny * off
            new_heading = math.atan2(nyy - cy, nxx - cx)
            dh = (new_heading - heading + math.pi) % (2 * math.pi) - math.pi
            dh = max(-0.5, min(0.5, dh))  # limit turn rate to avoid flipping at bulges
            heading += dh
            cx, cy = cx + math.cos(heading) * step, cy + math.sin(heading) * step
            cx, cy, wloc = recenter(cx, cy, heading)
            pts.append((cx, cy))
            widths.append(wloc)
            if step_i > 20 and math.hypot(cx - pts[0][0], cy - pts[0][1]) < step:
                closed = True
                break
        return pts, widths, closed

    # The very first component pixel found in raster-scan order is often an
    # unstable seed (a corner apex, a T-junction where a label touches the
    # line, a thin bit) — the walk can fall off within a handful of steps.
    # Try several seeds spread across the component and keep whichever
    # traces the farthest, preferring one that actually closes the loop.
    component_pixels = [i for i in range(w * h) if comp[i] == best_id]
    n_seeds = min(10, len(component_pixels))
    stride = max(1, len(component_pixels) // n_seeds)
    candidates = component_pixels[::stride][:n_seeds]

    best_result = None
    for idx in candidates:
        seed = (idx % w, idx // w)
        pts, widths, closed = walk(seed)
        if best_result is None or (closed and not best_result[2]) or (
            closed == best_result[2] and len(pts) > len(best_result[0])
        ):
            best_result = (pts, widths, closed)
        if closed:
            break
    pts, widths, closed = best_result
    log(f"trace: {len(candidates)} seed(s) tried, best gave {len(pts)} points, closed={closed}")
    if not closed:
        log("trace: did not close a loop — result may be incomplete "
            "(try a different --dark-threshold, or the shape may not be a single closed line)")

    if len(pts) < 20:
        raise RuntimeError(
            f"only traced {len(pts)} points across {len(candidates)} seed attempts — the "
            "line likely isn't a single connected closed loop at this --dark-threshold/--downsample"
        )

    widths_sorted = sorted(widths)
    med_w = widths_sorted[len(widths_sorted) // 2]
    log(f"trace: {len(pts)} points, median width {med_w * downsample:.1f}px (full-res)")

    return [(x * downsample, y * downsample) for x, y in pts], med_w * downsample


def resample(points: list[tuple[float, float]], spacing: float = 4.0):
    out = [points[0]]
    carry = 0.0
    n = len(points)
    for i in range(1, n + 1):
        a, b = points[i - 1], points[i % n]
        seg = math.hypot(b[0] - a[0], b[1] - a[1])
        t = spacing - carry
        while t <= seg:
            f = t / seg
            out.append((a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f))
            t += spacing
        carry = (carry + seg) % spacing
    return out


# ── Segment-planned piece fitting ─────────────────────────────────────────────
# Classifies the traced (and resampled) centerline into straight runs and
# corner zones by curvature, snaps corner turn angles to the game's
# 15-degree catalog and straight lengths to its 30px grid, then solves
# straight-run lengths so the loop closes. See BACKLOG-worthy detail in each
# method's docstring — this took a lot of iteration to get position-accurate,
# not just heading-accurate (early attempts closed the heading exactly while
# drifting hundreds of px off position).

class TrackFitter:
    def __init__(self, poly: list[tuple[float, float]], spacing: float, verbose: bool = True):
        self.poly = poly
        self.n = len(poly)
        self.spacing = spacing
        self.verbose = verbose
        self.tang = [self._tangent_heading(i) for i in range(self.n)]
        kap_raw = [
            sdiff(self.tang[(i + 3) % self.n], self.tang[(i - 3) % self.n]) / (6 * spacing)
            for i in range(self.n)
        ]
        smooth_k = 5
        self.kap = [
            sum(kap_raw[(i + j) % self.n] for j in range(-smooth_k, smooth_k + 1)) / (2 * smooth_k + 1)
            for i in range(self.n)
        ]

    def _log(self, msg):
        if self.verbose:
            print(msg, file=sys.stderr)

    def _tangent_heading(self, i):
        a = self.poly[(i - 3) % self.n]
        b = self.poly[(i + 3) % self.n]
        return math.degrees(math.atan2(b[0] - a[0], -(b[1] - a[1]))) % 360

    @staticmethod
    def _runs_of(flags):
        out = []
        start = 0
        for i in range(1, len(flags) + 1):
            if i == len(flags) or flags[i % len(flags)] != flags[start]:
                out.append([start, i - 1, flags[start]])
                start = i
        return out

    def fit(self):
        """Runs the full pipeline. Returns (pieces, start_pose, meta) where
        meta carries the global-rotation info needed to map other image
        points (e.g. a chosen start/finish point) into the same output
        space — see rotate_point_into_fit_space()."""
        straight_kap = math.degrees(1.0) / 800.0  # |radius| > 800px counts as "straight"
        is_straight = [abs(k) < straight_kap for k in self.kap]

        changed = True
        while changed:
            changed = False
            for r0, r1, v in self._runs_of(is_straight):
                if r1 - r0 + 1 < (28 if v else 7):
                    for i in range(r0, r1 + 1):
                        is_straight[i] = not v
                    changed = True
                    break

        straight_runs = [(r0, r1) for r0, r1, v in self._runs_of(is_straight) if v]
        if not straight_runs:
            raise RuntimeError("no straight sections detected — is this actually a closed circuit?")
        shift = max(straight_runs, key=lambda r: r[1] - r[0])[0]
        self.poly = self.poly[shift:] + self.poly[:shift]
        self.tang = self.tang[shift:] + self.tang[:shift]
        self.kap = self.kap[shift:] + self.kap[:shift]
        is_straight = is_straight[shift:] + is_straight[:shift]

        best_rho, best_cost = self._solve_global_rotation(is_straight)
        self._log(f"global rotation: {best_rho:+.1f} deg")
        cx0 = sum(p[0] for p in self.poly) / self.n
        cy0 = sum(p[1] for p in self.poly) / self.n
        rr = math.radians(best_rho)
        cr, sr = math.cos(rr), math.sin(rr)
        self.poly = [
            (cx0 + (x - cx0) * cr - (y - cy0) * sr, cy0 + (x - cx0) * sr + (y - cy0) * cr)
            for x, y in self.poly
        ]
        self.tang = [(t + best_rho) % 360 for t in self.tang]

        plan = self._build_plan(is_straight)
        self._log(f"plan: {len(plan)} straight runs; zones: {[len(s['zone']) for s in plan]}")
        self._snap_plan(plan)
        total = sum(z["dh_snap"] for s in plan for z in s["zone"])
        self._log(f"total heading change: {total} (must be +/-360)")
        for seg in plan:
            seg["zone"] = [part for z in seg["zone"] for part in self._split_sub(z)]
        self._log(f"zones after split: {[len(s['zone']) for s in plan]}")

        start_pose = (self.poly[0][0], self.poly[0][1], plan[0]["dir"])
        pieces, endc = self._build(plan, start_pose)
        gap = math.hypot(endc[0] - start_pose[0], endc[1] - start_pose[1])
        herr = abs(sdiff(endc[2], start_pose[2]))
        self._log(f"first chain: {len(pieces)} pieces, gap {gap:.1f}px, heading err {herr:.0f}")

        if herr < 1 and gap > 8:
            pieces, endc, gap = self._closure_descent(plan, start_pose)

        self._log(f"final: {len(pieces)} pieces, gap {gap:.1f}px, heading err {herr:.0f}")
        meta = {"rotation_deg": best_rho, "rotation_center": (cx0, cy0), "loop_gap_px": gap}
        return pieces, start_pose, meta

    def _solve_global_rotation(self, is_straight):
        best_rho, best_cost = 0.0, float("inf")
        for k in range(-75, 76):
            rho = k * 0.1
            cost = 0.0
            for r0, r1, v in self._runs_of(is_straight):
                if not v:
                    continue
                length = (r1 - r0 + 1) * self.spacing
                mid_t = (self.tang[(r0 + r1) // 2] + rho) % 360
                snap = round(mid_t / 15) * 15
                cost += length * sdiff(mid_t, snap) ** 2
            if cost < best_cost:
                best_cost, best_rho = cost, rho
        return best_rho, best_cost

    def _build_plan(self, is_straight):
        rl = self._runs_of(is_straight)
        if not rl[0][2]:
            rl = rl[1:] + rl[:1]
        plan = []
        for idx in range(0, len(rl), 2):
            r0, r1, v = rl[idx]
            assert v, "plan must alternate straight/corner"
            c0, c1 = (rl[idx + 1][0], rl[idx + 1][1]) if idx + 1 < len(rl) else (None, None)
            seg = {
                "s0": r0, "s1": r1,
                "dir_raw": self.tang[(r0 + r1) // 2],
                "len_raw": (r1 - r0 + 1) * self.spacing,
                "zone": [] if c0 is None else self._corner_zone(c0, c1),
            }
            plan.append(seg)
        return plan

    def _corner_zone(self, c0, c1):
        """Monotone segmentation of one corner region via hysteresis on the
        cumulative heading profile: a new sub-zone starts only when heading
        reverses more than HYST degrees from the running extremum. Plain
        curvature-sign-flip splitting produces many spurious noise splits;
        this doesn't."""
        hyst = 12.0
        n = self.n
        cum = [0.0]
        for i in range(c0, c1 + 1):
            cum.append(cum[-1] + sdiff(self.tang[(i + 1) % n], self.tang[i % n]))
        subs = []
        zs, ext, ext_i, direction = 0, cum[0], 0, 0

        def close_sub(zs_, end_):
            dh = cum[end_] - cum[zs_]
            if abs(dh) > 6:
                subs.append({"dh": dh, "arclen": (end_ - zs_) * self.spacing,
                             "i0": c0 + zs_, "i1": c0 + end_})

        for j in range(1, len(cum)):
            v = cum[j]
            if direction == 0:
                if abs(v - ext) > 2:
                    direction, ext, ext_i = (1 if v > ext else -1), v, j
            elif direction > 0:
                if v > ext:
                    ext, ext_i = v, j
                elif ext - v > hyst:
                    close_sub(zs, ext_i)
                    zs, direction, ext, ext_i = ext_i, -1, v, j
            else:
                if v < ext:
                    ext, ext_i = v, j
                elif v - ext > hyst:
                    close_sub(zs, ext_i)
                    zs, direction, ext, ext_i = ext_i, 1, v, j
        dh = cum[-1] - cum[zs]
        if abs(dh) > 6 or not subs:
            subs.append({"dh": dh, "arclen": (len(cum) - 1 - zs) * self.spacing,
                         "i0": c0 + zs, "i1": c0 + len(cum) - 1})

        # Fold trivial sub-zones into their bigger neighbor, and collapse
        # adjacent near-cancelling pairs (S-wobble like +15/-13), so gentle
        # wobble never becomes a spurious S-kink of snapped corners.
        changed = True
        while changed and len(subs) > 1:
            changed = False
            k = min(range(len(subs)), key=lambda q: abs(subs[q]["dh"]))
            if abs(subs[k]["dh"]) < 12:
                nb = k - 1 if k > 0 and (k == len(subs) - 1
                     or abs(subs[k - 1]["dh"]) >= abs(subs[k + 1]["dh"])) else k + 1
                subs[nb]["dh"] += subs[k]["dh"]
                subs[nb]["arclen"] += subs[k]["arclen"]
                subs[nb]["i0"] = min(subs[nb]["i0"], subs[k]["i0"])
                subs[nb]["i1"] = max(subs[nb]["i1"], subs[k]["i1"])
                del subs[k]
                changed = True
                continue
            for q in range(len(subs) - 1):
                s_pair = subs[q]["dh"] + subs[q + 1]["dh"]
                if abs(s_pair) < 12 and abs(subs[q]["dh"]) < 40:
                    subs[q]["dh"] = s_pair
                    subs[q]["arclen"] += subs[q + 1]["arclen"]
                    subs[q]["i1"] = subs[q + 1]["i1"]
                    del subs[q + 1]
                    changed = True
                    break
        return subs

    def _snap_plan(self, plan):
        """Snap straight directions & corner sub-zone headings to the
        15-degree grid, forcing each corner zone's total to close exactly
        onto the (already-snapped) direction of the next straight run."""
        for seg in plan:
            seg["dir"] = round(seg["dir_raw"] / 15) * 15 % 360
        for i, seg in enumerate(plan):
            nxt = plan[(i + 1) % len(plan)]
            subs = seg["zone"]
            if not subs:
                continue
            total = sdiff(nxt["dir"], seg["dir"])
            raw_sum = sum(z["dh"] for z in subs)
            while total < raw_sum - 180:
                total += 360
            while total > raw_sum + 180:
                total -= 360
            for z in subs:
                z["dh_snap"] = round(z["dh"] / 15) * 15
            resid = total - sum(z["dh_snap"] for z in subs)
            # Distribute the residual largest-sub-first WITHOUT reordering
            # the list — subs are a physical sequence; sorting in place
            # would scramble corner order even though headings still close.
            order = sorted(range(len(subs)), key=lambda q: -abs(subs[q]["dh"]))
            zi, step = 0, (15 if resid > 0 else -15)
            while abs(resid) >= 15:
                subs[order[zi]]["dh_snap"] += step
                resid -= step
                zi = (zi + 1) % len(subs)
            seg["zone"] = [z for z in subs if z["dh_snap"] != 0]

    def _sub_radius(self, z):
        """Robust corner radius for a sub-zone: 80th-percentile curvature
        over its polyline range (the raw peak is noise-spiky)."""
        ks = sorted(abs(self.kap[i % self.n]) for i in range(z["i0"], z["i1"] + 1))
        k80 = ks[min(len(ks) - 1, int(len(ks) * 0.8))]
        return math.degrees(1.0) / k80 if k80 > 1e-6 else 1e9

    def _split_at(self, z, m):
        """Split sub-zone z at polyline index m into two child subs. Returns
        None if the split is degenerate (index out of range, near-zero
        angle on either side, or opposite-signed halves — the latter would
        mean m sits at a genuine direction reversal, which isn't a valid
        split point for what's supposed to be a single-direction corner)."""
        i0, i1 = z["i0"], z["i1"]
        if not (i0 < m < i1):
            return None
        dh1 = sum(sdiff(self.tang[(i + 1) % self.n], self.tang[i % self.n]) for i in range(i0, m))
        dh2 = z["dh"] - dh1
        if abs(dh1) < 15 or abs(dh2) < 15 or dh1 * dh2 < 0:
            return None
        z1 = {"dh": dh1, "arclen": (m - i0) * self.spacing, "i0": i0, "i1": m,
              "dh_snap": round(dh1 / 15) * 15}
        z2 = {"dh": dh2, "arclen": (i1 - m) * self.spacing, "i0": m, "i1": i1,
              "dh_snap": z["dh_snap"] - z1["dh_snap"]}
        if z1["dh_snap"] == 0 or z2["dh_snap"] == 0:
            return None
        return z1, z2

    def _build_core(self, z):
        """The corner-family piece sequence for one sub-zone, with no lead/
        tail padding — see _corner_pieces for why the family comes from
        PEAK (robust) curvature."""
        left = z["dh_snap"] < 0
        mag = abs(z["dh_snap"])
        if mag == 0:
            return []
        radius_peak = self._sub_radius(z)
        core: list[dict] = []
        if radius_peak > 700:
            n = int(round(mag / 15))
            arc_len = CORNER_RADII["huge_corner"] * math.radians(15)
            gap_each = max(0.0, z["arclen"] - n * arc_len) / max(1, n)
            for i in range(n):
                if i:
                    core.extend(straights_for(gap_each))
                p = {"type": "huge_corner", "angle": 15, "walls": "both"}
                if left:
                    p["flip"] = True
                core.append(p)
        else:
            fam = min(CORNER_RADII, key=lambda f: abs(math.log(CORNER_RADII[f] / radius_peak)))
            left_mag = mag
            while left_mag > 0:
                a = min(90, left_mag)
                p = {"type": fam, "angle": a, "walls": "both"}
                if left:
                    p["flip"] = True
                core.append(p)
                left_mag -= a
        return core

    def _solve_lead_tail(self, z, h_in, core):
        """Lead/tail straight lengths (l1, l2) so core, entered at h_in,
        connects z's real endpoints A->B exactly (or as closely as a
        degenerate near-180-degree system allows — see the fallback below).
        Also returns whether either raw solved length came out negative
        (clamped to 0 by the caller) — a strong signal this core is a poor
        geometric fit for the real chord, used by _split_sub to decide
        whether to keep splitting rather than accept a bad fit."""
        a_pt = self.poly[z["i0"] % self.n]
        b_pt = self.poly[z["i1"] % self.n]
        end = chain_pose_only((0.0, 0.0, h_in), core)
        c_pt = (end[0], end[1])
        e1 = heading_dir(h_in)
        e2 = heading_dir((h_in + z["dh_snap"]) % 360)
        det = e1[0] * e2[1] - e1[1] * e2[0]
        rx = (b_pt[0] - a_pt[0]) - c_pt[0]
        ry = (b_pt[1] - a_pt[1]) - c_pt[1]
        if abs(det) > 0.25:  # well-conditioned: solve the 2x2 system exactly
            l1 = (rx * e2[1] - ry * e2[0]) / det
            l2 = (e1[0] * ry - e1[1] * rx) / det
        else:
            # Degenerate (hairpin: exit ~antiparallel to entry, or tiny
            # turn) — least-squares along the entry axis only. The lateral
            # residual is bounded by the radius mismatch and gets absorbed
            # by the next run's length solve.
            l1 = rx * e1[0] + ry * e1[1]
            l2 = 0.0
            if l1 < 0:
                l1, l2 = 0.0, -l1
        clamped = l1 < 0 or l2 < 0
        return l1, l2, clamped

    def _split_sub(self, z):
        """Recursively split large monotone subs (blended corner complexes,
        e.g. approach + hairpin) so each part gets its own radius fit and
        straight padding — a single family/radius fit badly on a big,
        non-uniformly-curving sweep (a hairpin's apex is much tighter than
        its approach/exit).

        Accept a zone as final only if BOTH: (a) a rough arclen-vs-family
        sanity check passes, and (b) the ACTUAL lead/tail solve (the same
        one _corner_pieces uses — reused here, not approximated, since the
        arclen check alone let a 195-degree sweep through that needed
        1354px of straight padding on a 736px arc — over 100% of its own
        length — to fake-fit a single family/radius) doesn't need excessive
        padding or a negative-length clamp. h_in doesn't matter for this
        check: only relative geometry affects the padding magnitude, and
        rotating the reference frame doesn't change that.

        Prefers splitting at a genuinely flat interior point (a real
        straight-ish inflection, e.g. an S-curve joining two corners); when
        there isn't one — a continuously-curving shape like a hairpin or
        loop has no flat spot at all — falls back to an arc-length midpoint
        split so a large zone always keeps getting smaller instead of
        giving up and staying one oversized arc."""
        mag = abs(z["dh_snap"])
        if mag < 90:
            return [z]
        r = self._sub_radius(z)
        fam_r = min(CORNER_RADII.values(), key=lambda cr: abs(math.log(cr / r)))
        if z["arclen"] < 1.4 * fam_r * math.radians(mag):
            core = self._build_core(z)
            l1, l2, clamped = self._solve_lead_tail(z, 0.0, core)
            if not clamped and abs(l1) + abs(l2) < 0.6 * z["arclen"]:
                return [z]

        i0, i1 = z["i0"], z["i1"]
        lo = i0 + max(3, (i1 - i0) // 6)
        hi = i1 - max(3, (i1 - i0) // 6)
        split = None
        if hi > lo:
            m = min(range(lo, hi + 1), key=lambda i: abs(self.kap[i % self.n]))
            split = self._split_at(z, m)
        if split is None:
            split = self._split_at(z, (i0 + i1) // 2)
        if split is None:
            return [z]  # truly can't make progress (e.g. a tiny zone) — keep as-is
        z1, z2 = split
        return self._split_sub(z1) + self._split_sub(z2)

    def _corner_pieces(self, z, h_in):
        """Pieces for one monotone sub-zone entered at heading h_in: the
        corner-family core (see _build_core) plus lead/tail straights
        SOLVED (_solve_lead_tail) so the emitted sequence's endpoint
        displacement matches the real sub-zone's endpoints (A->B) exactly.
        Symmetric arc-length padding isn't enough — it preserves path
        length but not the chord, and any radius mismatch would displace
        the whole rest of the chain by hundreds of px."""
        core = self._build_core(z)
        if not core:
            return []
        l1, l2, _clamped = self._solve_lead_tail(z, h_in, core)
        return straights_for(max(0.0, l1)) + core + straights_for(max(0.0, l2))

    def _build(self, plan, start_pose, tweak=None):
        """Chain the whole plan. Straight-run lengths are solved so each
        corner zone's EXIT lands laterally on the next run's line (shifting
        a zone's entry along the current direction moves its exit laterally
        relative to the next direction by L*sin(turn)) — pure
        projection-onto-next-zone-start would let lateral error compound
        around the whole lap. tweak: seg_index -> +/- px, for closure search."""
        pieces = []
        cursor = start_pose
        for i, seg in enumerate(plan):
            d = heading_dir(seg["dir"])
            nxt = plan[(i + 1) % len(plan)]
            zone_pcs, h_acc = [], seg["dir"]
            for z in seg["zone"]:
                zone_pcs.extend(self._corner_pieces(z, h_acc))
                h_acc = (h_acc + z["dh_snap"]) % 360

            zone_start = self.poly[(seg["s1"] + 3) % self.n]
            l_proj = (zone_start[0] - cursor[0]) * d[0] + (zone_start[1] - cursor[1]) * d[1]

            exit0 = chain_pose_only(cursor, zone_pcs)
            d_next = heading_dir(nxt["dir"])
            a_next = self.poly[nxt["s0"] % self.n]
            lat0 = d_next[0] * (exit0[1] - a_next[1]) - d_next[1] * (exit0[0] - a_next[0])
            slope = d_next[0] * d[1] - d_next[1] * d[0]
            if abs(slope) > 0.05:
                length = max(l_proj - 600, min(l_proj + 600, -lat0 / slope))
            else:
                length = l_proj
            if tweak and i in tweak:
                length += tweak[i]
            for p in straights_for(max(0.0, length)):
                placed, cursor = chain_piece(cursor, p)
                pieces.append(placed)
            for p in zone_pcs:
                placed, cursor = chain_piece(cursor, p)
                pieces.append(placed)
        return pieces, cursor

    def _closure_descent(self, plan, start_pose):
        """Greedy coordinate descent on each straight run's length (+/-30 to
        +/-120px moves) to close the loop position-wise, now that heading
        already closes exactly from the snap step."""
        tweak = {i: 0 for i in range(len(plan))}
        _, endc0 = self._build(plan, start_pose)
        best_gap = math.hypot(endc0[0] - start_pose[0], endc0[1] - start_pose[1])
        for _ in range(60):
            best_move = None
            for i in range(len(plan)):
                for dv in (-120, -60, -30, 30, 60, 120):
                    t2 = dict(tweak)
                    t2[i] += dv
                    _, e2 = self._build(plan, start_pose, t2)
                    g2 = math.hypot(e2[0] - start_pose[0], e2[1] - start_pose[1])
                    if g2 < best_gap - 0.5:
                        best_gap, best_move = g2, (i, dv)
            if best_move is None:
                break
            tweak[best_move[0]] += best_move[1]
        pieces, endc = self._build(plan, start_pose, tweak)
        applied = {k: v for k, v in tweak.items() if v}
        self._log(f"closure descent {applied}: gap {best_gap:.1f}px")
        return pieces, endc, best_gap


def rotate_point_into_fit_space(pt, meta):
    """Map a point through the same global rotation TrackFitter.fit()
    applied to the polyline, so it lands in the fitted pieces' coordinate
    space."""
    cx0, cy0 = meta["rotation_center"]
    rr = math.radians(meta["rotation_deg"])
    cr, sr = math.cos(rr), math.sin(rr)
    x, y = pt
    return (cx0 + (x - cx0) * cr - (y - cy0) * sr, cy0 + (x - cx0) * sr + (y - cy0) * cr)


# ── Payload emission ───────────────────────────────────────────────────────────

def emit_payload(pieces, start_pose, ref_point, meta, checkpoint_fracs=(0.25, 0.5, 0.75)):
    """Build the TrackPayload dict. ref_point is the reference point (already
    rotated into fit space via rotate_point_into_fit_space) used to choose
    which straight the car start/finish gate goes on."""
    all_pts = []
    cursor = start_pose
    for p in pieces:
        all_pts.extend(piece_center_path(cursor, p, samples=6))
        _, cursor = chain_piece(cursor, p)
    margin = 300  # corridor width + breathing room
    minx = min(pt[0] for pt in all_pts) - margin
    miny = min(pt[1] for pt in all_pts) - margin
    ox, oy = 150 - minx, 150 - miny

    placed = []
    for p in pieces:
        q = dict(p)
        q["x"] = round(p["x"] + ox, 2)
        q["y"] = round(p["y"] + oy, 2)
        q["rotation"] = round(p["rotation"], 2)
        placed.append(q)

    ref = (ref_point[0] + ox, ref_point[1] + oy)
    best = None
    cursor = (start_pose[0] + ox, start_pose[1] + oy, start_pose[2])
    for p in placed:
        if p["type"] == "straight":
            length = STRAIGHT_LEN[p["size"]]
            d = heading_dir(cursor[2])
            t = (ref[0] - cursor[0]) * d[0] + (ref[1] - cursor[1]) * d[1]
            t = max(0, min(length, t))
            qx, qy = cursor[0] + d[0] * t, cursor[1] + d[1] * t
            dist = math.hypot(qx - ref[0], qy - ref[1])
            if best is None or dist < best[0]:
                best = (dist, qx, qy, cursor[2], d)
        _, cursor = chain_piece(cursor, p)
    _, sx, sy, sh, sd = best

    grid = 24  # editor snap grid
    start_x, start_y = round(sx / grid) * grid, round(sy / grid) * grid
    finish = {
        "kind": "finish", "shape": "gate",
        "x": round(start_x + sd[0] * 180), "y": round(start_y + sd[1] * 180),
        "rotation": sh % 360,
    }

    chain_pts = []
    cursor = (start_pose[0] + ox, start_pose[1] + oy, start_pose[2])
    for p in placed:
        for q in piece_center_path(cursor, p, samples=6):
            chain_pts.append((q, cursor[2]))
        _, cursor = chain_piece(cursor, p)
    m = len(chain_pts)
    start_i = min(range(m), key=lambda i: math.hypot(
        chain_pts[i][0][0] - start_x, chain_pts[i][0][1] - start_y))
    checkpoints = []
    for frac in checkpoint_fracs:
        i = (start_i + int(m * frac)) % m
        (qx, qy), _h = chain_pts[i]
        a = chain_pts[(i - 2) % m][0]
        b = chain_pts[(i + 2) % m][0]
        rot = math.degrees(math.atan2(b[0] - a[0], -(b[1] - a[1]))) % 360
        checkpoints.append({"kind": "checkpoint", "shape": "gate",
                             "x": round(qx), "y": round(qy), "rotation": round(rot)})

    return {
        "startX": start_x, "startY": start_y, "startHeading": sh % 360,
        "pieces": placed, "markers": [finish] + checkpoints,
    }


def track_bounds(pieces):
    """Ports trackBounds() from TrackLayout.ts (conservative bbox: straight
    half-length or HALF_TRACK, corner outerR, in every direction)."""
    minx = miny = float("inf")
    maxx = maxy = float("-inf")
    for p in pieces:
        r = (max(STRAIGHT_LEN[p["size"]] / 2, HALF_TRACK) if p["type"] == "straight"
             else CORNER_OUTER_R[p["type"]])
        minx, maxx = min(minx, p["x"] - r), max(maxx, p["x"] + r)
        miny, maxy = min(miny, p["y"] - r), max(maxy, p["y"] + r)
    return minx, miny, maxx, maxy


# ── Corridor overlap detection ────────────────────────────────────────────────
# The fitter only reasons about the traced centerline and local heading
# closure — it has no notion of whether two DISTANT parts of the circuit
# (e.g. a tight chicane swinging back near an earlier straight) end up
# physically overlapping in world space. That class of bug doesn't show up
# in the centerline preview.
#
# The natural-sounding approach — render each piece's walls (ported from
# addPiecePaths() in TrackBarrierCanvas.ts) and test every pair of wall
# segments for a crossing — has a real blind spot: two exactly parallel or
# collinear overlapping segments never "cross" (their line-line determinant
# is zero), so a straight sitting squarely on top of another straight is
# invisible to a crossing test. That's not a hypothetical edge case — a road
# overlapping another road is *more* likely to be near-parallel than to cross
# at a sharp angle. Verified this failure mode directly: two identical
# straights placed exactly on top of each other produced zero detected
# crossings with the segment-intersection approach.
#
# What actually matters — do the two DRIVABLE CORRIDORS occupy the same
# space? — turns out to be simpler to answer directly: two 106px-wide
# corridors physically overlap iff their centerlines pass within 106px of
# each other. So: sample each piece's own centerline (independent of any
# chain cursor — a placed piece's x/y/rotation fully determines it), and
# flag any pair whose closest approach is under CORRIDOR. Verified against
# a controlled pair of parallel synthetic straights: flags every offset
# below 106px, clears at exactly 106px and above.
#
# The remaining problem is excluding pieces that are SUPPOSED to be close —
# chain neighbors, which naturally run near each other around a tight
# corner (not just touch at one exact point; a whole corner's worth of
# nearby pieces legitimately sits within one corridor-width of its
# neighbors). A first attempt tried to infer "is this a legitimate
# connection" from how close two pieces' entry/exit points are — this fails
# badly in tight/short-piece clusters (a compact chicane) where many
# UNRELATED pieces' endpoints coincidentally fall within any reasonable
# epsilon of each other, producing a densely over-connected graph (nodes
# with 4-5 "neighbors" instead of 2) that silenced almost everything.
#
# What actually works: pieces are simply excluded by ARRAY-INDEX proximity
# (circular, since the track is a closed loop). This is exact — not a
# heuristic — because find_corridor_overlaps is only ever called on a
# `pieces` list built by TrackFitter._build()'s sequential chain_piece()
# calls, so array order IS true physical chain order by construction.
# Verified against a synthetic multi-piece chicane (tight corners packed
# close together, the exact shape of geometry that breaks the endpoint-
# matching approach): zero false positives once HOP_EXCLUDE is large enough
# to span one corner complex; a piece cloned onto a topologically-distant
# piece's position is still caught. NOTE: this means the hop-exclusion is
# only meaningful for a fresh sequential fit — running it on a hand-edited/
# reordered piece list (e.g. one pasted back from the editor after manual
# rearranging) can misfire right at the reordered boundary, since the
# array position no longer matches the true chain position there.
HOP_EXCLUDE = 5

def piece_centerline_samples(piece, n=10):
    """[(t, world_point), ...] along this piece's own centerline, t in
    [0, 1] from entry to exit — independent of chain order, since a placed
    piece's x/y/rotation already fully determines its shape in world space."""
    c = connectors(piece)
    rex, rey = rotate_cw(c["entryX"], c["entryY"], piece["rotation"])
    entry = (piece["x"] + rex, piece["y"] + rey)
    if piece["type"] == "straight":
        rxx, rxy = rotate_cw(c["exitX"], c["exitY"], piece["rotation"])
        exit_ = (piece["x"] + rxx, piece["y"] + rxy)
        return [(k / n, (entry[0] + (exit_[0] - entry[0]) * k / n,
                          entry[1] + (exit_[1] - entry[1]) * k / n)) for k in range(n + 1)]
    pts = [(0.0, entry)]
    for k in range(1, n + 1):
        frac = k / n
        part = dict(piece)
        part["angle"] = piece["angle"] * frac
        cc = connectors(part)
        rxx, rxy = rotate_cw(cc["exitX"], cc["exitY"], piece["rotation"])
        pts.append((frac, (piece["x"] + rxx, piece["y"] + rxy)))
    return pts


def find_corridor_overlaps(pieces, clearance=CORRIDOR, hop_exclude=HOP_EXCLUDE, samples=10):
    """Returns [(piece_i, piece_j, (x, y), dist_px), ...] for pairs of
    pieces more than hop_exclude apart in the (circular) sequence whose
    centerlines pass within `clearance` of each other."""
    per_piece = [piece_centerline_samples(p, samples) for p in pieces]
    centers = []
    for samp in per_piece:
        cx = sum(pt[0] for _t, pt in samp) / len(samp)
        cy = sum(pt[1] for _t, pt in samp) / len(samp)
        r = max(math.hypot(pt[0] - cx, pt[1] - cy) for _t, pt in samp)
        centers.append((cx, cy, r))

    found = []
    n = len(pieces)
    for i in range(n):
        cx_i, cy_i, r_i = centers[i]
        for j in range(i + 1, n):
            hop = min(j - i, n - (j - i))
            if hop <= hop_exclude:
                continue
            cx_j, cy_j, r_j = centers[j]
            if math.hypot(cx_i - cx_j, cy_i - cy_j) > r_i + r_j + clearance:
                continue  # broad-phase reject
            best_d, best_pt = float("inf"), None
            for _t1, p1 in per_piece[i]:
                for _t2, p2 in per_piece[j]:
                    d = math.hypot(p1[0] - p2[0], p1[1] - p2[1])
                    if d < best_d:
                        best_d, best_pt = d, ((p1[0] + p2[0]) / 2, (p1[1] + p2[1]) / 2)
            if best_d < clearance:
                found.append((i, j, best_pt, best_d))
    return found


# ── Preview rendering ──────────────────────────────────────────────────────────

def render_preview(poly, pieces, start_pose, corridor_width, out_path, overlaps=None):
    xs = [p[0] for p in poly]
    ys = [p[1] for p in poly]
    pad = 80
    minx, miny = min(xs) - pad, min(ys) - pad
    w = int(max(xs) - min(xs) + pad * 2)
    h = int(max(ys) - min(ys) + pad * 2)
    scale = min(1.0, 1400 / w)
    img = Image.new("RGB", (max(1, int(w * scale)), max(1, int(h * scale))), (10, 10, 22))
    dr = ImageDraw.Draw(img)

    def to_img(p):
        return ((p[0] - minx) * scale, (p[1] - miny) * scale)

    n = len(poly)
    for i in range(n):
        dr.line([to_img(poly[i]), to_img(poly[(i + 1) % n])],
                 fill=(120, 40, 40), width=max(1, int(corridor_width * scale)))

    cursor = start_pose
    for p in pieces:
        path = piece_center_path(cursor, p, samples=10)
        prev = to_img((cursor[0], cursor[1]))
        for q in path:
            cur = to_img(q)
            dr.line([prev, cur], fill=(60, 255, 120), width=2)
            prev = cur
        _, cursor = chain_piece(cursor, p)

    si = to_img((start_pose[0], start_pose[1]))
    dr.ellipse([si[0] - 5, si[1] - 5, si[0] + 5, si[1] + 5], outline=(0, 230, 255), width=2)

    for _i, _j, pt, _d in overlaps or []:
        op = to_img(pt)
        dr.ellipse([op[0] - 10, op[1] - 10, op[0] + 10, op[1] + 10], outline=(255, 40, 40), width=3)

    img.save(out_path)


# ── CLI ──────────────────────────────────────────────────────────────────────

def main() -> int:
    parser = argparse.ArgumentParser(
        description="Fit delta-v-racing track pieces to a track-map image.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__,
    )
    parser.add_argument("source", help="Local image path or URL")
    parser.add_argument("-o", "--out", help="Output JSON path (default: <source-stem>-track.json)")
    parser.add_argument("--preview", help="Preview PNG path (default: alongside --out)")
    parser.add_argument("--corridor-width", type=float, default=CORRIDOR,
                         help=f"Target wall-to-wall corridor width in game px (default {CORRIDOR})")
    parser.add_argument("--start-point", metavar="X,Y",
                         help="Full-resolution image pixel coords of a point on the desired "
                              "start/finish straight (see tools/pixel-picker.py). Default: "
                              "wherever the tracer happens to begin (arbitrary).")
    parser.add_argument("--dark-threshold", type=int, default=90,
                         help="0-255 darkness threshold for the line mask (default 90)")
    parser.add_argument("--downsample", type=int, default=2,
                         help="Trace at 1/N resolution for speed (default 2)")
    parser.add_argument("--spacing", type=float, default=4.0,
                         help="Resample spacing in game px along the traced centerline (default 4.0)")
    parser.add_argument("-q", "--quiet", action="store_true", help="Suppress progress output")
    args = parser.parse_args()

    def log(msg):
        if not args.quiet:
            print(msg, file=sys.stderr)

    stem = Path(urllib.request.urlparse(args.source).path or args.source).stem or "track"
    out_path = Path(args.out) if args.out else Path(f"{stem}-track.json")
    preview_path = Path(args.preview) if args.preview else out_path.with_suffix(".png")

    log(f"loading {args.source} ...")
    image = load_image(args.source, log=log)
    log(f"image: {image.size[0]}x{image.size[1]} {image.mode}")

    points_fullres, width_fullres = trace_centerline(
        image, downsample=args.downsample, dark_threshold=args.dark_threshold, log=log,
    )
    if args.start_point:
        sx, sy = (float(v) for v in args.start_point.split(","))
        nearest_i = min(range(len(points_fullres)),
                         key=lambda i: (points_fullres[i][0] - sx) ** 2 + (points_fullres[i][1] - sy) ** 2)
        points_fullres = points_fullres[nearest_i:] + points_fullres[:nearest_i]
    else:
        log("no --start-point given — car start/finish will land on an arbitrary straight; "
            "use tools/pixel-picker.py to find good coordinates and re-run with --start-point")

    scale = args.corridor_width / width_fullres
    log(f"scale factor: {scale:.4f} (measured line width {width_fullres:.1f}px -> "
        f"target corridor {args.corridor_width:.0f}px)")
    scaled_points = [(x * scale, y * scale) for x, y in points_fullres]
    poly = resample(scaled_points, args.spacing)

    fitter = TrackFitter(poly, args.spacing, verbose=not args.quiet)
    pieces, start_pose, meta = fitter.fit()

    ref_point_scaled = (points_fullres[0][0] * scale, points_fullres[0][1] * scale)
    ref_point = rotate_point_into_fit_space(ref_point_scaled, meta)
    payload = emit_payload(pieces, start_pose, ref_point, meta)

    out_path.write_text(json.dumps(payload))
    log("checking for corridor overlaps between non-adjacent pieces...")
    overlaps_fit_space = find_corridor_overlaps(pieces)
    render_preview(fitter.poly, pieces, start_pose, args.corridor_width, preview_path,
                    overlaps=overlaps_fit_space)

    n_straight = sum(1 for p in pieces if p["type"] == "straight")
    n_corner = len(pieces) - n_straight
    minx, miny, maxx, maxy = track_bounds(pieces)
    canvas_w = (maxx - minx) + CANVAS_PAD * 2
    canvas_h = (maxy - miny) + CANVAS_PAD * 2
    canvas_area = canvas_w * canvas_h

    print(f"wrote {out_path} ({len(pieces)} pieces: {n_straight} straight + {n_corner} corner; "
          f"loop gap {meta['loop_gap_px']:.1f}px)")
    print(f"wrote {preview_path}")
    if len(pieces) > MAX_PIECES:
        print(f"WARNING: {len(pieces)} pieces exceeds the editor's {MAX_PIECES}-piece cap "
              f"(TrackEditor.ts MAX_PIECES) — import will likely need manual trimming.")
    if canvas_area > IOS_CANVAS_LIMIT_PX:
        print(f"WARNING: render canvas ~{canvas_area / 1e6:.1f}MP ({canvas_w:.0f}x{canvas_h:.0f}) "
              f"exceeds the ~16.7MP iOS WebKit canvas-area limit — likely to fail to render on iPhone/iPad.")
    elif canvas_area > IOS_CANVAS_LIMIT_PX * 0.9:
        print(f"NOTE: render canvas ~{canvas_area / 1e6:.1f}MP is close to the ~16.7MP iOS limit — "
              f"worth checking on a real iOS device.")
    if overlaps_fit_space:
        # Report in the JSON's own (translated) coordinate space, not the
        # fitter's internal one, so these numbers match what you'll see
        # selecting pieces in the editor.
        overlaps_out_space = find_corridor_overlaps(payload["pieces"])
        print(f"WARNING: {len(overlaps_out_space)} corridor overlap(s) found — two pieces' drivable "
              f"surfaces physically occupy the same space even though they aren't adjacent in the "
              f"sequence (see the red circles in {preview_path}). The fitter only closes the loop's "
              f"centerline/heading; it doesn't know about this. Fix in the editor by nudging/"
              f"rerouting one of the pieces (Ctrl+Z-safe) — this exact kind of overlap has happened "
              f"before around a tight chicane swinging back near another straight:")
        for i, j, pt, dist in overlaps_out_space:
            pi, pj = payload["pieces"][i], payload["pieces"][j]
            print(f"  piece {i} ({pi['type']} @ {pi['x']:.0f},{pi['y']:.0f}) x "
                  f"piece {j} ({pj['type']} @ {pj['x']:.0f},{pj['y']:.0f}) at ~({pt[0]:.0f},{pt[1]:.0f}) "
                  f"(centerlines {dist:.0f}px apart, corridor needs {CORRIDOR:.0f}px)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
