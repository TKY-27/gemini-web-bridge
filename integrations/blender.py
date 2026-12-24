"""Run inside Blender with -- <output directory> [frame]."""

import json
import sys
from pathlib import Path

import bpy

destination, *frames = sys.argv[sys.argv.index("--") + 1:]
output = Path(destination)
scene = bpy.context.scene
result = {
    "scene": scene.name,
    "camera": scene.camera.name if scene.camera else None,
    "frames": [scene.frame_start, scene.frame_end],
    "objects": [{"name": obj.name, "type": obj.type} for obj in scene.objects],
}

if frames:
    scene.frame_set(int(frames[0]))
    render = scene.render
    render.use_compositing = False
    render.use_sequencer = False
    render.use_multiview = False
    render.image_settings.file_format = "PNG"
    render.filepath = str(output / "preview.png")
    bpy.ops.render.render(write_still=True)
    if not (output / "preview.png").is_file():
        raise RuntimeError("Blender did not produce a preview")
    result.update(frame=scene.frame_current, image="preview.png")

with (output / "result.json").open("x", encoding="utf-8") as file:
    json.dump(result, file, ensure_ascii=False, indent=2)
