import express from "express";
import rateLimit from "express-rate-limit";
import { createBusinessOsService } from "../services/business-os.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function errorResponse(res, error) {
  const code = String(error?.code || "");
  const status = code === "AGENT_OS_DATABASE_UNAVAILABLE" ? 503
    : code === "ORCHESTRATOR_DISABLED" ? 423
    : code === "TASK_POLICY_BLOCKED" ? 403
    : code === "TASK_STATE_CONFLICT" ? 409
    : error instanceof TypeError ? 400 : 500;
  const message = status === 500 ? "The business operating system could not complete this request." : String(error?.message || "Request failed.");
  if (status === 500) console.error("[business-os] request failed:", error?.name || "Error", code || "UNCLASSIFIED");
  return res.status(status).json({ error: message, code: code || "BUSINESS_OS_ERROR" });
}

export function createBusinessOsRouter({ requireAuth, getSql, isEnabled = () => false } = {}) {
  if (typeof requireAuth !== "function" || typeof getSql !== "function") {
    throw new TypeError("Business OS router requires authentication and a Neon SQL provider.");
  }
  const router = express.Router();
  const service = createBusinessOsService({ getSql, isEnabled });
  const createLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 8, standardHeaders: "draft-7", legacyHeaders: false });
  const dispatchLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: "draft-7", legacyHeaders: false });

  router.use(requireAuth);

  router.get("/status", async (_req, res) => {
    try { return res.json(await service.status()); }
    catch (error) { return errorResponse(res, error); }
  });

  router.post("/tasks", createLimiter, async (req, res) => {
    try {
      const result = await service.createTask({
        objective: req.body?.objective,
        requesterId: req.sessionToken || "jarvis-session",
        idempotencyKey: req.get("Idempotency-Key") || ""
      });
      return res.status(result.duplicate ? 200 : 201).json(result);
    } catch (error) { return errorResponse(res, error); }
  });

  router.get("/tasks", async (req, res) => {
    try {
      const limit = Number(req.query?.limit || 25);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) return res.status(400).json({ error: "Limit must be an integer between 1 and 100." });
      const status = typeof req.query?.status === "string" ? req.query.status : "";
      return res.json({ tasks: await service.listTasks({ limit, status }) });
    } catch (error) { return errorResponse(res, error); }
  });

  router.get("/tasks/:taskId", async (req, res) => {
    if (!UUID.test(req.params.taskId)) return res.status(400).json({ error: "Task ID must be a UUID." });
    try {
      const task = await service.getTask(req.params.taskId);
      return task ? res.json({ task }) : res.status(404).json({ error: "Task not found." });
    } catch (error) { return errorResponse(res, error); }
  });

  router.post("/tasks/:taskId/dispatch", dispatchLimiter, async (req, res) => {
    if (!UUID.test(req.params.taskId)) return res.status(400).json({ error: "Task ID must be a UUID." });
    try {
      const result = await service.dispatchReadOnly(req.params.taskId);
      return result ? res.json(result) : res.status(404).json({ error: "Task not found." });
    } catch (error) { return errorResponse(res, error); }
  });

  router.get("/evaluations", async (_req, res) => {
    try { return res.json(await service.evaluations({ persist: false })); }
    catch (error) { return errorResponse(res, error); }
  });

  router.post("/evaluations/run", dispatchLimiter, async (_req, res) => {
    try { return res.json(await service.evaluations({ persist: true })); }
    catch (error) { return errorResponse(res, error); }
  });

  return router;
}
