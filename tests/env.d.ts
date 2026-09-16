import "cloudflare:workers";

declare module "cloudflare:workers" {
  interface ProvidedEnv extends Env {
    TEST_MIGRATIONS: D1Migration[];
  }
}

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: Array<{ name: string; queries: string[] }>;
    }
  }
}
