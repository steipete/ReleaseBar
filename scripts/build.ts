import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import {
  buildDashboard,
  normalizeBuildOptions,
  validOwnerSlug,
  validRepoSlug,
} from "./lib/dashboard.js";
import type { ReleaseBarConfig } from "../src/types.js";

const root = process.cwd();
const distDir = path.join(root, "dist");
const configPath = path.join(root, "releasebar.config.json");
const publicDir = path.join(root, "src");
const { values } = parseArgs({
  options: {
    check: { type: "boolean" },
    "assets-only": { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});

function validateSources(config: ReleaseBarConfig & { includeRepos?: string[] }) {
  if (
    !Array.isArray(config?.owners) ||
    config.owners.some(
      (owner) =>
        typeof owner?.login !== "string" ||
        !validOwnerSlug(owner.login) ||
        (owner.type !== "user" && owner.type !== "org"),
    )
  )
    throw new Error("owners must be a list of user or org entries with valid logins");
  for (const key of ["includeRepos", "excludeRepos"] as const) {
    const list = config[key];
    if (
      list !== undefined &&
      (!Array.isArray(list) ||
        list.some((repo) => typeof repo !== "string" || !validRepoSlug(repo)))
    ) {
      throw new Error(`${key} must be a list of owner/name repositories`);
    }
  }
  if (!config.owners.length && !config.includeRepos?.length) {
    throw new Error("Provide at least one entry in owners or includeRepos");
  }
  for (const key of ["includeForks", "includeArchived", "includeUnreleased"] as const) {
    if (config[key] !== undefined && typeof config[key] !== "boolean") {
      throw new Error(`${key} must be a boolean`);
    }
  }
}

async function finishStaticAssets(): Promise<void> {
  await mkdir(path.join(distDir, "data"), { recursive: true });

  for (const file of [
    "favicon.ico",
    "favicon.svg",
    "apple-touch-icon.png",
    "og-card.png",
    "github-app-logo.svg",
    "github-app-logo.png",
  ]) {
    await copyFile(path.join(publicDir, file), path.join(distDir, file));
  }
  for (const file of [
    "jetbrains-mono-latin-400-normal.woff2",
    "jetbrains-mono-latin-700-normal.woff2",
  ]) {
    await copyFile(
      path.join(root, "node_modules", "@fontsource", "jetbrains-mono", "files", file),
      path.join(distDir, file),
    );
  }

  await copyFile(path.join(distDir, "index.html"), path.join(distDir, "404.html"));
}

async function main() {
  if (values.help) {
    console.log(
      "Usage: build [--check | --assets-only]\n  --check        Fetch and validate data without writing files\n  --assets-only  Copy static assets without fetching data",
    );
    return;
  }
  if (values.check && values["assets-only"]) {
    throw new Error("--check and --assets-only cannot be used together");
  }
  const config = JSON.parse(await readFile(configPath, "utf8")) as ReleaseBarConfig;
  if (values["assets-only"]) {
    await finishStaticAssets();
    return;
  }

  validateSources(config);
  const payload = await buildDashboard(
    normalizeBuildOptions(config, {
      token: process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "",
      log: (message) => process.stdout.write(`${message}\n`),
    }),
  );

  if (values.check) {
    console.log(JSON.stringify(payload.totals, null, 2));
    return;
  }

  await finishStaticAssets();
  await writeFile(
    path.join(distDir, "data", "projects.json"),
    `${JSON.stringify(payload, null, 2)}\n`,
  );
  console.log(`built ${payload.projects.length} projects at ${payload.generatedAt}`);
}

await main();
