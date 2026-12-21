import { slugOwner, validRepoSlug } from "../scripts/lib/dashboard.js";
import { jsonResponse } from "./http.js";
import { repositoryPublicCacheBarrier } from "./owner-metadata-read.js";
import type { Env } from "./runtime.js";

export async function repositoryRequest(url: URL, env: Env) {
  const [, , , rawOwner, rawRepo] = url.pathname.split("/");
  const owner = slugOwner(decodeURIComponent(rawOwner ?? ""));
  const repo = decodeURIComponent(rawRepo ?? "").toLowerCase();
  const fullName = `${owner}/${repo}`;
  if (!validRepoSlug(fullName)) {
    return jsonResponse({ error: "invalid repository" }, 400, { "cache-control": "no-store" });
  }
  const barrier = await repositoryPublicCacheBarrier(env, fullName);
  if (barrier === "blocked") {
    return jsonResponse({ error: "repository unavailable" }, 404, {
      "cache-control": "no-store",
    });
  }
  return { owner, repo, fullName, barrier };
}
