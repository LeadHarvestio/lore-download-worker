import { createLongformService } from "./service.js";

/** /api/longform: add a long video (link or raw MP4 upload), follow its free scan, play it, resume or delete it. */
export function registerLongformRoutes(app, auth, { dir, service = createLongformService({ dir }) } = {}) {
  const fail = (res, error) => res.status(error?.status || 500).json({ error: String(error?.message || error) });
  app.post("/api/longform", auth, (req, res) => {
    try { res.status(202).json({ id: service.fromLink(req.body?.url) }); } catch (error) { fail(res, error); }
  });
  app.post("/api/longform/upload", auth, async (req, res) => {
    if (!/^(video\/mp4|application\/octet-stream)/i.test(req.headers["content-type"] || "")) return res.status(415).json({ error: "Send the MP4 as the request body." });
    try { res.status(202).json({ id: await service.fromUpload(req, req.headers["x-filename"]) }); } catch (error) { fail(res, error); }
  });
  app.get("/api/longform/disk", auth, (_req, res) => { try { res.set("Cache-Control", "no-store").json(service.disk()); } catch (error) { fail(res, error); } });
  // The app sends every long-video id it still has; folders it doesn't list (deleted, or lost track of) are removed.
  app.post("/api/longform/sweep", auth, (req, res) => {
    const keep = req.body?.keep;
    if (!Array.isArray(keep) || keep.some(k => typeof k !== "string")) return res.status(400).json({ error: "Send keep: the ids the app still has." });
    try { res.json({ removed: service.sweep(keep), ...service.disk() }); } catch (error) { fail(res, error); }
  });
  app.get("/api/longform/:id", auth, (req, res) => {
    const state = service.state(req.params.id, req.query.scan === "1");
    state ? res.json(state) : res.status(404).json({ error: "Not found" });
  });
  app.post("/api/longform/:id/resume", auth, (req, res) => service.resume(req.params.id) ? res.json(service.state(req.params.id)) : res.status(404).json({ error: "Not found" }));
  // Express answers Range requests, so the app can play any part of a 2-hour video.
  app.get("/api/longform/:id/video", auth, (req, res) => {
    const file = service.videoPath(req.params.id);
    file ? res.sendFile(file, { headers: { "Content-Type": "video/mp4", "Cache-Control": "private, max-age=300" } }) : res.status(404).json({ error: "Not found" });
  });
  // Stills for Claude's look at possible action: ?t=12.5,13.5,... (seconds), &w=512 (width).
  app.get("/api/longform/:id/frames", auth, async (req, res) => {
    try {
      const frames = await service.frames(req.params.id, String(req.query.t || "").split(","), Number(req.query.w) || 512);
      frames ? res.json({ frames }) : res.status(404).json({ error: "Not found" });
    } catch (error) { fail(res, error); }
  });
  app.delete("/api/longform/:id", auth, (req, res) => service.remove(req.params.id) ? res.json({ deleted: true }) : res.status(409).json({ error: "It's being scanned right now." }));
  return service;
}
