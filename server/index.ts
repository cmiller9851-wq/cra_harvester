import express, { type Request, Response, NextFunction } from "express";
import { registerRoutes } from "./routes";
import { serveStatic } from "./static";
import { createServer } from "http";
import { runCascadeDaemon } from "./cascade_daemon";
import { startHarvestScheduler } from "./harvest";
import { runMigrations, pingDb } from "./db";

const app = express();
const httpServer = createServer(app);

declare module "http" {
  interface IncomingMessage {
    rawBody: unknown;
  }
}

app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

app.use(express.urlencoded({ extended: false }));

// Liveness: process is up. Readiness: database reachable.
app.get("/healthz", (_req, res) => {
  res.status(200).json({ status: "ok" });
});

app.get("/readyz", async (_req, res) => {
  const ping = await pingDb();
  res.status(ping.ok ? 200 : 503).json({
    status: ping.ok ? "ready" : "not_ready",
    database: { configured: ping.configured, ok: ping.ok, error: ping.error ?? null },
  });
});

export function log(message: string, source = "express") {
  const formattedTime = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });
  console.log(`${formattedTime} [${source}] ${message}`);
}

app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;
  res.on("finish", () => {
    if (path.startsWith("/api")) {
      log(`${req.method} ${path} ${res.statusCode} in ${Date.now() - start}ms`);
    }
  });
  next();
});

// Bind the port BEFORE any database work. Boot migrations and the seed query
// wait on Postgres (up to the 5s connect + 10s statement timeouts each), so a
// slow or unreachable DATABASE_URL used to delay listen() past the platform
// health-check window and fail the deploy. /healthz is registered above and
// answers as soon as the socket is bound; DB state is reported by /readyz.
const portRaw = (process.env.PORT || "5000").trim();
const port = Number(portRaw);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`[Boot] Invalid PORT value ${JSON.stringify(portRaw)}; expected an integer 1-65535.`);
  process.exit(1);
}
httpServer.on("error", (err: NodeJS.ErrnoException) => {
  console.error(`[Boot] HTTP server error on port ${port}: ${err.code || ""} ${err.message}`);
  process.exit(1);
});
httpServer.listen({ port, host: "0.0.0.0", reusePort: true }, () => {
  log(`serving on port ${port}`);
});

(async () => {
  // Production wiring: migrate first, then routes/seed, then the job.
  // A DB failure is logged and surfaced on /readyz + /api/status; it does
  // not crash the process or hang requests.
  const migration = await runMigrations();
  if (!migration.ok) {
    console.error(
      `[Boot] Database not ready (configured=${migration.configured}): ${migration.error ?? "unknown"}. ` +
        "Set DATABASE_URL on the Koyeb service to the cra-harvester-db connection string.",
    );
  }

  await registerRoutes(httpServer, app);

  if (migration.ok) {
    startHarvestScheduler();
  } else {
    console.error("[Boot] Harvest scheduler NOT started: database unavailable.");
  }
  runCascadeDaemon().catch((err) => console.error("[Cascade Daemon] Failed to start:", err));

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    const status = err.status || err.statusCode || 500;
    const message = err.message || "Internal Server Error";
    if (!res.headersSent) res.status(status).json({ message });
    console.error("[API] Unhandled error:", message);
  });

  if (process.env.NODE_ENV === "production") {
    serveStatic(app);
  } else {
    const { setupVite } = await import("./vite");
    await setupVite(httpServer, app);
  }

  log("boot wiring complete (routes registered)");
})().catch((err) => {
  // Keep /healthz answering but make the failure loud in the runtime logs.
  console.error("[Boot] Wiring failed:", (err as Error).message);
});
