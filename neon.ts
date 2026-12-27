import { defineConfig } from "@neon/config/v1";

export default defineConfig({
  functions: {
    memory: {
      name: "ownmind mcp server",
      source: "src/index.ts",
      env: {
        // Secret every AI tool sends to prove it is you. Lives in .env.local, never in git.
        MEMORY_API_KEY: { value: process.env.MEMORY_API_KEY, required: true },
        // Password for the web UI at /app (12+ characters). Leave it out and the web UI stays off.
        UI_PASSWORD: { value: process.env.UI_PASSWORD, required: false },
        // Search by meaning with Cloudflare's embedding models (ownmind embeddings on). Leave them out and it stays off.
        CLOUDFLARE_ACCOUNT_ID: { value: process.env.CLOUDFLARE_ACCOUNT_ID, required: false },
        CLOUDFLARE_API_TOKEN: { value: process.env.CLOUDFLARE_API_TOKEN, required: false },
      },
    },
  },
});
