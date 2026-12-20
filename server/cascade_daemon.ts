import axios from "axios";
import { storage } from "./storage";
import { executeHarvestCycle } from "./harvest";

// Cascade monitor: watches derived addresses for a balance threshold and,
// when reached, records a harvest cycle. It never moves funds and never
// claims a split was executed. Disabled unless CASCADE_ENABLED=true,
// because it needs payment-code derivations in the DB to have any input.

const THRESHOLD_BTC = 75.0;
const MONITOR_INTERVAL = 10 * 60 * 1000;

async function checkTransactionThreshold(address: string): Promise<boolean> {
  try {
    const response = await axios.get(`https://blockchain.info/rawaddr/${address}`, { timeout: 8000 });
    if (response.status === 200) {
      const balance = response.data.final_balance / 10 ** 8;
      if (balance >= THRESHOLD_BTC) {
        console.log(`[Cascade Daemon] Threshold detected: ${balance} BTC on ${address}`);
        return true;
      }
    }
  } catch (error: any) {
    console.error(`[Cascade Daemon] Monitoring error for ${address}: ${error.message}`);
  }
  return false;
}

export async function runCascadeDaemon(): Promise<void> {
  if ((process.env.CASCADE_ENABLED || "").toLowerCase() !== "true") {
    console.log("[Cascade Daemon] Disabled (set CASCADE_ENABLED=true to arm).");
    return;
  }
  console.log("[Cascade Daemon] Armed and monitoring derivations...");
  setInterval(async () => {
    try {
      const derivations = await storage.getPaymentCodeDerivations();
      for (const derivation of derivations) {
        const reached = await checkTransactionThreshold(derivation.derivedAddress);
        if (reached) {
          await executeHarvestCycle(
            `CASCADE THRESHOLD REACHED: ${derivation.derivedAddress}`,
            { force: true },
          ).catch((err) => console.error("[Cascade Daemon] Harvest cycle failed:", (err as Error).message));
        }
      }
    } catch (err) {
      console.error("[Cascade Daemon] Cycle failed:", (err as Error).message);
    }
  }, MONITOR_INTERVAL);
}
