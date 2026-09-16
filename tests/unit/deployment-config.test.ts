import { describe, expect, it } from "vitest";
import wranglerSource from "../../wrangler.jsonc?raw";

type DeploymentEnvironment = {
  d1_databases: Array<{
    binding: string;
    database_name: string;
    migrations_dir: string;
  }>;
  secrets: { required: string[] };
  triggers: { crons: string[] };
  vars: Record<string, string>;
};

type WranglerConfig = {
  env: {
    preview: DeploymentEnvironment;
    production: DeploymentEnvironment;
  };
};

const config = JSON.parse(wranglerSource) as WranglerConfig;

describe("deployment configuration", () => {
  it("isolates preview and production D1 databases and secrets", () => {
    const preview = config.env.preview;
    const production = config.env.production;

    expect(preview.vars.APP_ENV).toBe("preview");
    expect(production.vars.APP_ENV).toBe("production");
    expect(preview.d1_databases).toEqual([
      {
        binding: "DB",
        database_name: "signal-feed-preview",
        migrations_dir: "migrations",
      },
    ]);
    expect(production.d1_databases).toEqual([
      {
        binding: "DB",
        database_name: "signal-feed-production",
        migrations_dir: "migrations",
      },
    ]);
    expect(preview.d1_databases[0]?.database_name).not.toBe(
      production.d1_databases[0]?.database_name,
    );
    expect(preview.secrets.required).toContain("ADMIN_API_TOKEN");
    expect(production.secrets.required).toContain("ADMIN_API_TOKEN");
  });

  it("disables preview cron and bounds the production canary", () => {
    expect(config.env.preview.triggers.crons).toEqual([]);
    expect(config.env.production.triggers.crons).toEqual(["*/15 * * * *"]);
    expect(config.env.preview.vars.MAX_FEEDS_PER_RUN).toBe("5");
    expect(config.env.production.vars.MAX_FEEDS_PER_RUN).toBe("5");
  });
});
