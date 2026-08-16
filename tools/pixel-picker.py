"""
pixel-picker.py — click an image to build a numbered list of pixel
coordinates, for reading off x,y values (e.g. anchor points on a reference
screenshot) without eyeballing them in an image editor.

Not part of the game build — a standalone desktop utility. Run directly:

    python3 tools/pixel-picker.py

Requires Pillow (PIL) in addition to the stdlib:

    python3 -m pip install pillow

HOW TO USE:
  1. "Open File..." for a local image, or "Open URL..." to fetch one
     (headers include a browser User-Agent since some hosts, e.g. Reddit,
     reject the default urllib one).
  2. Click anywhere on the image. Each click is numbered and appended to
     the list on the right, in original-image pixel coordinates (the image
     is scaled down to fit the window, but coordinates are always reported
     at full resolution).
  3. "Undo" (or Ctrl+Z) removes the most recent point.
  4. "Copy" puts the full list on the clipboard, formatted as:
         1 (2707, 1554)
         2 (2467, 1623)
         ...
"""

from __future__ import annotations

import io
import tkinter as tk
import urllib.request
from tkinter import filedialog, messagebox, simpledialog, ttk

from PIL import Image, ImageTk

MAX_DISPLAY_W = 1300
MAX_DISPLAY_H = 850
MARKER_R = 5
FETCH_HEADERS = {"User-Agent": "Mozilla/5.0 (pixel-picker.py)"}


class PixelPicker:
    def __init__(self, root: tk.Tk) -> None:
        self.root = root
        root.title("Pixel Picker")

        # (original_x, original_y, canvas_oval_id, canvas_text_id) per click
        self.points: list[tuple[int, int, int, int]] = []
        self.scale = 1.0
        self.pil_image: Image.Image | None = None
        self.tk_image: ImageTk.PhotoImage | None = None

        toolbar = ttk.Frame(root, padding=6)
        toolbar.pack(side=tk.TOP, fill=tk.X)
        ttk.Button(toolbar, text="Open File...", command=self.open_file).pack(side=tk.LEFT, padx=2)
        ttk.Button(toolbar, text="Open URL...", command=self.open_url).pack(side=tk.LEFT, padx=2)
        ttk.Button(toolbar, text="Undo (Ctrl+Z)", command=self.undo).pack(side=tk.LEFT, padx=2)
        ttk.Button(toolbar, text="Clear All", command=self.clear_all).pack(side=tk.LEFT, padx=2)
        ttk.Button(toolbar, text="Copy to Clipboard", command=self.copy_to_clipboard).pack(side=tk.LEFT, padx=2)

        self.status_var = tk.StringVar(value="Open an image to begin.")
        ttk.Label(toolbar, textvariable=self.status_var).pack(side=tk.LEFT, padx=14)

        body = ttk.Frame(root)
        body.pack(side=tk.TOP, fill=tk.BOTH, expand=True)

        canvas_frame = ttk.Frame(body)
        canvas_frame.pack(side=tk.LEFT, fill=tk.BOTH, expand=True)
        self.canvas = tk.Canvas(canvas_frame, background="#222222", cursor="crosshair")
        self.canvas.pack(fill=tk.BOTH, expand=True)
        self.canvas.bind("<Button-1>", self.on_click)

        output_frame = ttk.Frame(body, padding=(6, 6))
        output_frame.pack(side=tk.RIGHT, fill=tk.Y)
        ttk.Label(output_frame, text="Points").pack(anchor="w")
        self.output_text = tk.Text(output_frame, width=22, wrap="none", font=("Consolas", 10))
        self.output_text.pack(fill=tk.Y, expand=True)

        root.bind("<Control-z>", lambda _e: self.undo())
        root.bind("<Control-Z>", lambda _e: self.undo())

    # ── Image loading ────────────────────────────────────────────────────────

    def open_file(self) -> None:
        path = filedialog.askopenfilename(
            title="Open image",
            filetypes=[
                ("Images", "*.png *.jpg *.jpeg *.gif *.bmp *.webp"),
                ("All files", "*.*"),
            ],
        )
        if not path:
            return
        try:
            image = Image.open(path)
            image.load()
        except Exception as err:  # noqa: BLE001 - surface any load failure to the user
            messagebox.showerror("Failed to open image", str(err))
            return
        self.load_image(image, path)

    def open_url(self) -> None:
        url = simpledialog.askstring("Open URL", "Image URL:", parent=self.root)
        if not url:
            return
        try:
            req = urllib.request.Request(url, headers=FETCH_HEADERS)
            with urllib.request.urlopen(req, timeout=15) as resp:
                data = resp.read()
            image = Image.open(io.BytesIO(data))
            image.load()
        except Exception as err:  # noqa: BLE001
            messagebox.showerror("Failed to fetch image", str(err))
            return
        self.load_image(image, url)

    def load_image(self, image: Image.Image, source: str) -> None:
        if image.mode not in ("RGB", "RGBA", "L"):
            image = image.convert("RGBA")
        self.pil_image = image
        self.clear_all()

        w, h = image.size
        self.scale = min(1.0, MAX_DISPLAY_W / w, MAX_DISPLAY_H / h)
        disp_w, disp_h = max(1, round(w * self.scale)), max(1, round(h * self.scale))
        display_image = image.resize((disp_w, disp_h), Image.LANCZOS) if self.scale != 1.0 else image

        self.tk_image = ImageTk.PhotoImage(display_image)
        self.canvas.delete("all")
        self.canvas.config(width=disp_w, height=disp_h, scrollregion=(0, 0, disp_w, disp_h))
        self.canvas.create_image(0, 0, anchor="nw", image=self.tk_image, tags="bg")

        pct = round(self.scale * 100)
        self.status_var.set(f"{source}  —  {w}x{h}px, displayed at {pct}%")

    # ── Click handling ───────────────────────────────────────────────────────

    def on_click(self, event: tk.Event) -> None:
        if self.pil_image is None:
            return
        orig_x = round(event.x / self.scale)
        orig_y = round(event.y / self.scale)

        n = len(self.points) + 1
        oval_id = self.canvas.create_oval(
            event.x - MARKER_R, event.y - MARKER_R, event.x + MARKER_R, event.y + MARKER_R,
            fill="#ff3333", outline="white",
        )
        text_id = self.canvas.create_text(
            event.x, event.y - MARKER_R - 8, text=str(n), fill="#ffee00",
            font=("Consolas", 10, "bold"),
        )
        self.points.append((orig_x, orig_y, oval_id, text_id))
        self.refresh_output()

    def undo(self) -> None:
        if not self.points:
            return
        _, _, oval_id, text_id = self.points.pop()
        self.canvas.delete(oval_id)
        self.canvas.delete(text_id)
        self.refresh_output()

    def clear_all(self) -> None:
        for _, _, oval_id, text_id in self.points:
            self.canvas.delete(oval_id)
            self.canvas.delete(text_id)
        self.points = []
        self.refresh_output()

    # ── Output ───────────────────────────────────────────────────────────────

    def format_output(self) -> str:
        return "\n".join(f"{i} ({x}, {y})" for i, (x, y, _, _) in enumerate(self.points, start=1))

    def refresh_output(self) -> None:
        self.output_text.delete("1.0", tk.END)
        self.output_text.insert(tk.END, self.format_output())
        self.output_text.see(tk.END)

    def copy_to_clipboard(self) -> None:
        text = self.format_output()
        self.root.clipboard_clear()
        self.root.clipboard_append(text)
        self.root.update()  # keeps the clipboard content available after the window closes
        self.status_var.set(f"Copied {len(self.points)} point(s) to clipboard.")


def main() -> None:
    root = tk.Tk()
    PixelPicker(root)
    root.mainloop()


if __name__ == "__main__":
    main()
