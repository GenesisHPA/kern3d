#!/usr/bin/env python3
# Usage on the station: sudo python3 mkcursor.py /usr/share/icons/kern3d-none
# An invisible Xcursor theme for the station's kiosk (cage draws the pointer, CSS cannot hide it).
import os, struct, sys
root = sys.argv[1]
d = os.path.join(root, "cursors"); os.makedirs(d, exist_ok=True)
def image(size):
    w = h = size
    return struct.pack("<9I", 36, 0xFFFD0002, size, 1, w, h, 0, 0, 0) + b"\0" * (4 * w * h)
sizes = [24, 32, 48]
imgs = [image(s) for s in sizes]
pos = 16 + 12 * len(sizes)
toc = b""
for s, im in zip(sizes, imgs):
    toc += struct.pack("<3I", 0xFFFD0002, s, pos); pos += len(im)
data = b"Xcur" + struct.pack("<3I", 16, 0x10000, len(sizes)) + toc + b"".join(imgs)
open(os.path.join(d, "default"), "wb").write(data)
names = "left_ptr arrow pointer hand1 hand2 text xterm crosshair move grab grabbing wait watch progress not-allowed col-resize row-resize ew-resize ns-resize n-resize s-resize e-resize w-resize nesw-resize nwse-resize top_left_arrow".split()
for n in names:
    p = os.path.join(d, n)
    if not os.path.lexists(p): os.symlink("default", p)
open(os.path.join(root, "index.theme"), "w").write("[Icon Theme]\nName=kern3d-none\nComment=Invisible pointer for the touch kiosk\n")
print("ok", len(names) + 1)
