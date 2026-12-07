export function registerScrubSpriteRoutes(app, { service, auth, enabled }) {
  const gate = (req, res, next) => {
    if (!enabled()) return res.status(503).json({ error: "Worker authentication is required for scrub assets." });
    return auth(req, res, next);
  };
  const route = fn => async (req, res) => {
    try { await fn(req, res); }
    catch (error) { res.status(error.status || 500).set("Cache-Control", "no-store").json({ error: String(error.message).slice(0, 500) }); }
  };
  const jobId = req => {
    if (!/^[a-f0-9]{64}$/.test(req.params.jobId)) throw Object.assign(Error("Invalid scrub job."), { status: 400 });
    return req.params.jobId;
  };
  app.post("/api/scrub-sprites", gate, route(async (req, res) => {
    if (!req.body || Object.keys(req.body).some(key => !["clipFilename", "retry"].includes(key)) ||
        req.body.retry !== undefined && typeof req.body.retry !== "boolean")
      throw Object.assign(Error("Provide only a source filename and optional boolean retry."), { status: 400 });
    const result = await service.request(req.body.clipFilename, req.body.retry === true);
    res.status(result.status === "ready" ? 200 : 202).set("Cache-Control", "no-store").json(result);
  }));
  app.get("/api/scrub-sprites/:jobId", gate, route(async (req, res) =>
    res.set("Cache-Control", "no-store").json(await service.get(jobId(req)))));
  app.get("/api/scrub-sprites/:jobId/sheets/:sheet", gate, route(async (req, res) => {
    const lease = await service.acquireSheet(jobId(req), req.params.sheet);
    res.once("close", lease.release);
    res.type("jpeg").set("Cache-Control", "private, max-age=3600").sendFile(lease.file, error => {
      lease.release();
      if (error && !res.headersSent) res.status(404).end();
    });
  }));
}
