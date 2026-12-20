import type { Express } from "express";
import type { Server } from "http";
import { storage } from "./storage";
import { api } from "@shared/routes";
import { z } from "zod";
import { executeHarvestCycle } from "./harvest";
import { registerChatRoutes } from "./replit_integrations/chat";
import { registerImageRoutes } from "./replit_integrations/image";
import { decodeProtocolToken } from "./token_decoder";
import { deriveAddressFromPaymentCode } from "./payment_deriver";

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  registerChatRoutes(app);
  registerImageRoutes(app);
  
  app.get(api.items.list.path, async (req, res) => {
    const items = await storage.getHarvestedItems();
    res.json(items);
  });

  app.post(api.items.create.path, async (req, res) => {
    try {
      const input = api.items.create.input.parse(req.body);
      const item = await storage.createHarvestedItem(input);
      res.status(201).json(item);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: err.errors[0].message });
      }
      throw err;
    }
  });

  app.get(api.items.get.path, async (req, res) => {
    const item = await storage.getHarvestedItem(Number(req.params.id));
    if (!item) {
      return res.status(404).json({ message: "Item not found" });
    }
    res.json(item);
  });

  app.delete(api.items.delete.path, async (req, res) => {
    const item = await storage.getHarvestedItem(Number(req.params.id));
    if (!item) {
      return res.status(404).json({ message: "Item not found" });
    }
    await storage.deleteHarvestedItem(Number(req.params.id));
    res.status(204).send();
  });

  // Yield routes
  app.get(api.yield.latest.path, async (req, res) => {
    const report = await storage.getLatestYieldReport();
    if (!report) {
      return res.status(404).json({ message: "No reports found" });
    }
    res.json(report);
  });

  app.get(api.yield.history.path, async (req, res) => {
    const history = await storage.getYieldHistory();
    res.json(history);
  });

  app.post(api.yield.audit.path, async (req, res) => {
    try {
      const report = await executeHarvestCycle("MANUAL AUDIT SUCCESSFUL");
      res.json(report);
    } catch (err) {
      console.error("Audit failed:", err);
      res.status(500).json({ message: "Audit failed" });
    }
  });

  app.post(api.tokens.decode.path, async (req, res) => {
    try {
      const { b64_string } = api.tokens.decode.input.parse(req.body);
      const result = await decodeProtocolToken(b64_string);
      
      await storage.createProtocolToken({
        rawB64: b64_string,
        decodedFragment: result.type === "JWT" ? JSON.stringify(result.payload) : result.preview,
        validJwt: result.type === "JWT",
        sourceType: "api_decode"
      });

      res.json({
        success: true,
        data: result
      });
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: err.errors[0].message });
      }
      res.status(400).json({ message: (err as Error).message });
    }
  });

  app.post(api.payments.derive.path, async (req, res) => {
    try {
      const { payment_code, index } = api.payments.derive.input.parse(req.body);
      
      // Check if we already have this derivation
      let derivation = await storage.getPaymentCodeDerivationByCode(payment_code);
      
      if (!derivation || derivation.derivationIndex !== index) {
        const address = deriveAddressFromPaymentCode(payment_code, index);
        derivation = await storage.createPaymentCodeDerivation({
          paymentCode: payment_code,
          derivedAddress: address,
          derivationIndex: index
        });
      }
      
      res.json({ address: derivation.derivedAddress });
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: err.errors[0].message });
      }
      res.status(400).json({ message: (err as Error).message });
    }
  });

  // Auto-seed if empty; a DB failure must not prevent the server from booting
  try {
    const existing = await storage.getHarvestedItems();
    if (existing.length === 0) {
      await storage.createHarvestedItem({
        title: "Primary Ledger",
        sourceUrl: "https://arweave.net/sHqUBKFeS42-CMCvNqPR31yEP63qSJG3ImshfwzJJF8",
        status: "completed",
        content: "Protocol anchor manifest verified."
      });
      // Trigger initial harvest report
      await executeHarvestCycle("INITIAL PROTOCOL BOOT");
    }
  } catch (err) {
    console.error("[Seed] Skipped:", (err as Error).message);
  }

  return httpServer;
}
