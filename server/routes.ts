import type { Express, Request, Response, NextFunction } from "express";
import type { Server } from "http";
import { timingSafeEqual } from "crypto";
import { storage } from "./storage";
import { api } from "@shared/routes";
import { z } from "zod";
import { executeHarvestCycle, getHarvestState } from "./harvest";
import { pingDb, dbConfigured } from "./db";
import { registerChatRoutes } from "./replit_integrations/chat";
import { registerImageRoutes } from "./replit_integrations/image";
import { decodeProtocolToken } from "./token_decoder";
import { decodePaymentCode, PaymentCodeError } from "./payment_deriver";

// Every async handler is wrapped: a DB failure returns 503 JSON fast
// instead of hanging the request (the previous production failure mode).
function wrap(fn: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, _next: NextFunction) => {
    fn(req, res).catch((err) => {
      console.error(`[API] ${req.method} ${req.path} failed:`, (err as Error).message);
      if (!res.headersSent) {
        res.status(503).json({ message: "Service unavailable", detail: (err as Error).message });
      }
    });
  };
}

// Mutating / cost-triggering endpoints fail closed: they require
// Authorization: Bearer $ADMIN_TOKEN, and are disabled entirely when
// ADMIN_TOKEN is unset. Read endpoints stay public.
function requireAdmin(req: Request, res: Response, next: NextFunction) {
  const expected = (process.env.ADMIN_TOKEN || "").trim();
  if (!expected) {
    return res.status(503).json({ message: "Mutations disabled: ADMIN_TOKEN not set" });
  }
  const provided = (req.header("authorization") || "").replace(/^Bearer\s+/i, "");
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  return next();
}

export async function registerRoutes(httpServer: Server, app: Express): Promise<Server> {
  // Chat/image routes spend OpenAI credits and write DB rows: admin-only.
  app.use(["/api/conversations", "/api/generate-image"], requireAdmin);
  registerChatRoutes(app);
  registerImageRoutes(app);

  // Public production proof: DB reachability, row counts, latest report,
  // and harvest job state. No secrets, no connection strings.
  app.get(
    "/api/status",
    wrap(async (_req, res) => {
      const ping = await pingDb();
      let items: number | null = null;
      let reports: number | null = null;
      let latestReport: { id: number; header: string; createdAt: string } | null = null;
      if (ping.ok) {
        const [itemRows, history] = await Promise.all([
          storage.getHarvestedItems(),
          storage.getYieldHistory(),
        ]);
        items = itemRows.length;
        reports = history.length;
        if (history[0]) {
          latestReport = {
            id: history[0].id,
            header: history[0].reportHeader,
            createdAt: new Date(history[0].createdAt).toISOString(),
          };
        }
      }
      res.status(ping.ok ? 200 : 503).json({
        service: "cra_harvester",
        production: ping.ok && reports !== null && reports > 0,
        database: { configured: dbConfigured(), ok: ping.ok, error: ping.error ?? null },
        counts: { harvestedItems: items, yieldReports: reports },
        latestReport,
        harvest: getHarvestState(),
        adminMutationsEnabled: Boolean((process.env.ADMIN_TOKEN || "").trim()),
        cascadeEnabled: (process.env.CASCADE_ENABLED || "").toLowerCase() === "true",
        timestamp: new Date().toISOString(),
      });
    }),
  );

  app.get(
    api.items.list.path,
    wrap(async (_req, res) => {
      res.json(await storage.getHarvestedItems());
    }),
  );

  app.post(
    api.items.create.path,
    requireAdmin,
    wrap(async (req, res) => {
      try {
        const input = api.items.create.input.parse(req.body);
        res.status(201).json(await storage.createHarvestedItem(input));
      } catch (err) {
        if (err instanceof z.ZodError) {
          res.status(400).json({ message: err.errors[0].message });
          return;
        }
        throw err;
      }
    }),
  );

  app.get(
    api.items.get.path,
    wrap(async (req, res) => {
      const item = await storage.getHarvestedItem(Number(req.params.id));
      if (!item) {
        res.status(404).json({ message: "Item not found" });
        return;
      }
      res.json(item);
    }),
  );

  app.delete(
    api.items.delete.path,
    requireAdmin,
    wrap(async (req, res) => {
      const item = await storage.getHarvestedItem(Number(req.params.id));
      if (!item) {
        res.status(404).json({ message: "Item not found" });
        return;
      }
      await storage.deleteHarvestedItem(Number(req.params.id));
      res.status(204).send();
    }),
  );

  app.get(
    api.yield.latest.path,
    wrap(async (_req, res) => {
      const report = await storage.getLatestYieldReport();
      if (!report) {
        res.status(404).json({ message: "No reports found" });
        return;
      }
      res.json(report);
    }),
  );

  app.get(
    api.yield.history.path,
    wrap(async (_req, res) => {
      res.json(await storage.getYieldHistory());
    }),
  );

  app.post(
    api.yield.audit.path,
    requireAdmin,
    wrap(async (_req, res) => {
      const report = await executeHarvestCycle("MANUAL AUDIT", { force: true });
      if (!report) {
        res.status(409).json({ message: "Cycle skipped", harvest: getHarvestState() });
        return;
      }
      res.json(report);
    }),
  );

  app.post(
    api.tokens.decode.path,
    requireAdmin,
    wrap(async (req, res) => {
      try {
        const { b64_string } = api.tokens.decode.input.parse(req.body);
        const result = await decodeProtocolToken(b64_string);
        await storage.createProtocolToken({
          rawB64: b64_string,
          decodedFragment: result.type === "JWT" ? JSON.stringify(result.payload) : result.preview,
          validJwt: result.type === "JWT",
          sourceType: "api_decode",
        });
        res.json({ success: true, data: result });
      } catch (err) {
        if (err instanceof z.ZodError) {
          res.status(400).json({ message: err.errors[0].message });
          return;
        }
        res.status(400).json({ message: (err as Error).message });
      }
    }),
  );

  app.post(
    api.payments.derive.path,
    requireAdmin,
    wrap(async (req, res) => {
      try {
        const { payment_code, index } = api.payments.derive.input.parse(req.body);
        // Real BIP47 decode + validation (base58check, version 0x47, curve check).
        // Deriving the indexed payment address needs the sender's notification
        // input private key, so this endpoint fails closed (501) instead of
        // returning or storing the old sha256-simulated "bc1q..." address.
        const decoded = decodePaymentCode(payment_code);
        res.status(501).json({
          message:
            "BIP47 payment address derivation requires the sender private key of the notification transaction input; " +
            "this service does not hold it and does not return fabricated addresses.",
          code: "bip47_sender_key_required",
          index,
          paymentCode: {
            valid: true,
            version: decoded.version,
            notificationAddress: decoded.notificationAddress,
            compressedPubkey: decoded.compressedPubkey,
          },
        });
      } catch (err) {
        if (err instanceof z.ZodError) {
          res.status(400).json({ message: err.errors[0].message });
          return;
        }
        if (err instanceof PaymentCodeError) {
          res.status(err.status).json({ message: err.message, code: err.code });
          return;
        }
        res.status(400).json({ message: (err as Error).message });
      }
    }),
  );

  // Auto-seed the anchor item if empty; a DB failure must not prevent boot.
  try {
    const existing = await storage.getHarvestedItems();
    if (existing.length === 0) {
      await storage.createHarvestedItem({
        title: "Primary Ledger",
        sourceUrl: "https://arweave.net/sHqUBKFeS42-CMCvNqPR31yEP63qSJG3ImshfwzJJF8",
        status: "completed",
        content: "Protocol anchor manifest verified.",
      });
      console.log("[Seed] Primary Ledger item created.");
    }
  } catch (err) {
    console.error("[Seed] Skipped:", (err as Error).message);
  }

  return httpServer;
}
