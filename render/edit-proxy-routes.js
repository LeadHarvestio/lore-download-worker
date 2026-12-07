export function registerEditProxyRoutes(app, { service, auth, enabled }) {
  const gate = (req, res, next) => enabled() ? auth(req, res, next)
    : res.status(503).json({ error: "Worker authentication is required for edit proxies." });
  const route = fn => async (req, res) => {
    try { await fn(req, res); }
    catch (error) { if (!res.headersSent) res.status(error.status || 500).set("Cache-Control", "no-store")
      .json({ error: error.safe ? error.message : "Edit proxy is unavailable. Use Original or retry." }); }
  };
  const id = req => {
    if (!/^[a-f0-9]{64}$/.test(req.params.jobId)) throw Object.assign(Error("Invalid edit proxy job."), { status: 400, safe: true });
    return req.params.jobId;
  };
  app.post("/api/edit-proxies", gate, route(async (req, res) => {
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body) ||
        Object.keys(req.body).some(key => !["clipFilename", "retry"].includes(key)) ||
        req.body.retry !== undefined && typeof req.body.retry !== "boolean")
      return res.status(400).json({ error: "Provide only a source filename and optional boolean retry." });
    const result = await service.request(req.body.clipFilename, req.body.retry === true);
    res.status(result.status === "ready" ? 200 : 202).set("Cache-Control", "no-store").json(result);
  }));
  app.get("/api/edit-proxies/:jobId", gate, route(async (req, res) =>
    res.set("Cache-Control", "no-store").json(await service.get(id(req)))));
  app.get("/api/edit-proxies/:jobId/preview.mp4", gate, route(async (req, res) => {
    const lease = await service.acquireFile(id(req));
    res.once("close", lease.release);
    res.type("mp4").set("Cache-Control", "private, max-age=3600").sendFile(lease.file, error => {
      lease.release(); if (error && !res.headersSent) res.status(404).end();
    });
  }));
}
