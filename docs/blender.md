# Blender from Gemini Desktop and Agent Platform

For automated multi-step 3D creation, editing, multi-angle preview rendering, Python (`bpy`) scripting, and `.glb`/`.obj`/`.stl` export with Gemini Web models—or to expose Headless Blender directly to Gemini Desktop and other MCP clients via `mcp-serve`—see the [Local Agent & Tool Platform guide](agent.md).

Use the standalone helper below when Gemini Desktop only has folder access without MCP and you want a manual, single-action confirmation workflow. Gemini writes a request, you approve it in your terminal, and Gemini can read the result in the same folder. This works independently of the gateway.

1. Put a **trusted** Blender scene in a dedicated folder you can share with Gemini. Keep private assets out of that folder. Use Node.js 24+ and a recent Blender with `--offline-mode` on your PATH. On macOS the helper also finds Blender in Applications.
2. Ask Gemini to create `blender-request.json` in the folder. For example, replace `Studio.blend` with your filename and paste this prompt.

   > Write a file named blender-request.json containing only {"action":"render","scene":"Studio.blend","frame":1} in the shared folder. Wait for me to run Blender. When I tell you the result folder, read result.json and review preview.png.

   If Gemini has read-only access, ask for the JSON in chat and save it as `blender-request.json` yourself. You need local write access to the folder.
3. From the Bridge checkout, run the following command with the folder path.

   ```sh
   node integrations/blender.mjs "/path/to/shared folder"
   ```

4. Check the action, scene path and frame. Type `y` to run once. Any other answer cancels. Give Gemini the printed `blender-result-…` folder name or attach the files if your app cannot see new files.

To list objects, the active camera and the frame range without rendering, use `{"action":"inspect","scene":"Studio.blend"}`. Each run creates a new folder. A render uses the scene's renderer and resolution, with the compositor, sequencer and multiview disabled. It can take time and may differ from the final composite.

Use a scene filename starting with a letter, number or underscore, followed by letters, numbers, spaces, dots, underscores or hyphens. Subfolders, symlinks, extra fields, shell commands and Python input are rejected. Render frames must be integers from 1 to 1048574.

Blender runs with your local file permissions. Factory startup, offline mode and disabled script auto-execution do not sandbox a scene or its linked resources. Only approve files you trust and control. Review outputs before sharing them.
