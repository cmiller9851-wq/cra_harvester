# CRA Harvester (3160)

<!-- QuickPrompt Solutions CTA -->
<p align="center">
  <a href="https://quickprompt.solutions/plans?utm_source=github&utm_medium=readme&utm_campaign=cra_harvester&utm_content=readme_pro"><img alt="Creator Pro $19/mo" src="https://img.shields.io/badge/Creator%20Pro-%2419%2Fmo-f4bc4f?style=for-the-badge"></a>
  <a href="https://quickprompt.solutions/plans?utm_source=github&utm_medium=readme&utm_campaign=cra_harvester&utm_content=readme_team"><img alt="Team $79/mo" src="https://img.shields.io/badge/Team-%2479%2Fmo-0f0c29?style=for-the-badge"></a>
  <a href="https://quickprompt.solutions/go/api?utm_source=github&utm_medium=readme&utm_campaign=cra_harvester&utm_content=readme_api"><img alt="Metered Governed API $0.25 per run" src="https://img.shields.io/badge/Metered%20API-%240.25%2Frun-2ea44f?style=for-the-badge"></a>
</p>

> **QuickPrompt Solutions**: [Creator Pro, $19/mo](https://buy.stripe.com/14A3cp7P5gZMaNW3IQ8IU0b?client_reference_id=src_gh_cra_harvester_pro&utm_source=github&utm_medium=readme&utm_campaign=cra_harvester&utm_content=readme_pro) · [Team, $79/mo](https://buy.stripe.com/bJeaERd9pbFsg8g0wE8IU01?client_reference_id=src_gh_cra_harvester_team&utm_source=github&utm_medium=readme&utm_campaign=cra_harvester&utm_content=readme_team) · [Metered Governed API, $0.25/run](https://quickprompt.solutions/go/api?utm_source=github&utm_medium=readme&utm_campaign=cra_harvester&utm_content=readme_api) · [Public proof](https://quickprompt.solutions/proof?utm_source=github&utm_medium=readme&utm_campaign=cra_harvester&utm_content=readme_proof)

**Status:** ACTIVE | **Node:** Middletown

### **System Core**
* **Persistence:** Hourly audit via GitHub Actions.
* **Execution:** Threaded local controller (iPhone).
* **Registry:** Arweave Ω1 / SSRN #5568280.

### **Directives**
1. Run `main_controller.py` for local sync.
2. Monitor `/audits` for automated receipts.

**ESTATE SECURED. ALL VECTORS LIVE.**

### **Deploy (static client slice)**
The smallest safe deployable slice is the static client on Cloudflare Pages.
`wrangler.jsonc` points Pages at the Vite output directory:

```bash
npm ci
npx vite build        # client only -> dist/public (NOT `npm run build`,
                      # which also bundles the Express server)
npx wrangler pages deploy dist/public --project-name cra-harvester
```

Or connect the repo in Cloudflare Pages with build command `npx vite build`
and output directory `dist/public`. `client/public/_redirects` provides the
SPA fallback. The dashboard/items UI calls `/api/*`; without the server
deployed those panels show their empty/error states.

**Not deployed by this slice:** the Express server (`server/`), the Python
entrypoints (`main.py` etc.), `settlements/`, `attached_assets/`, and the
Solidity contracts (`DominanceGavel.sol`, `SovereignOverride.sol` — these
stay undeployed). `.dockerignore` keeps the same paths out of the Docker
build context.

**Full server (separate, gated step):** `npm run build && npm start`
(`node dist/index.cjs`, port `PORT`, default 5000) requires a provisioned
Postgres database — `server/db.ts` throws at boot without `DATABASE_URL`,
and `migrations/` must be applied first. Before any public server deploy,
add authentication/authorization: the item create/delete, yield-audit,
token-decode, payment-derive, and OpenAI chat/image endpoints are currently
unauthenticated, a Telegram polling bot starts on boot if a token is set,
and the cascade daemon polls on an interval. Environment variable names
only are documented in `.env.example`; never commit real values, and rotate
any credential that has ever been committed to this repository.
