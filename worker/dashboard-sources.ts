import { dashboardCacheKey, validOwnerSlug } from "../scripts/lib/dashboard.js";
import { ownerListFromUrl, repoListFromUrl, uniqueSorted } from "./app-shell.js";
import { dashboardSchemaVersion, maxCustomSources } from "./config.js";
import { optionsFromUrl, readProfile } from "./dashboard-cache.js";
import type { Env } from "./runtime.js";

export async function dashboardSources(url: URL, env: Env, primaryOwner: string | null) {
  if (primaryOwner !== null && !validOwnerSlug(primaryOwner)) {
    return { error: "invalid owner" };
  }

  const options = optionsFromUrl(url);
  const profile = primaryOwner ? await readProfile(env, primaryOwner) : null;
  const hiddenProfileOwners = new Set(profile?.hiddenOwners ?? []);
  const hiddenProfileRepos = new Set(profile?.hiddenRepos ?? []);
  const extraOwnerSlugs = uniqueSorted([
    ...(profile?.includeOwners ?? []),
    ...ownerListFromUrl(url, primaryOwner ?? undefined),
  ]).filter((owner) => owner !== primaryOwner && !hiddenProfileOwners.has(owner));
  const includeRepos = uniqueSorted([
    ...(profile?.includeRepos ?? []),
    ...repoListFromUrl(url),
  ]).filter(
    (repo) => !hiddenProfileOwners.has(repo.split("/")[0] ?? "") && !hiddenProfileRepos.has(repo),
  );
  if (extraOwnerSlugs.length + includeRepos.length > maxCustomSources) {
    return { error: `too many custom sources; max ${maxCustomSources}`, noStore: true };
  }
  if (!primaryOwner && extraOwnerSlugs.length === 0 && includeRepos.length === 0) {
    return { error: "at least one owner or repo is required" };
  }
  const ownerSlugs =
    primaryOwner && !hiddenProfileOwners.has(primaryOwner)
      ? [primaryOwner, ...extraOwnerSlugs]
      : extraOwnerSlugs;
  const tokenSources = { owners: ownerSlugs, repos: includeRepos };
  // The primary owner has its own cache-key field, even when hidden by the profile.
  const keyInput = {
    owner: primaryOwner ?? "custom",
    owners: extraOwnerSlugs,
    repos: includeRepos,
    salt: profile?.updatedAt,
    ...options,
    schemaVersion: dashboardSchemaVersion,
  };
  const releaseKey = dashboardCacheKey({ ...keyInput, includeReleaseData: true });
  const metadataKey = dashboardCacheKey({ ...keyInput, includeReleaseData: false });
  return { options, profile, tokenSources, releaseKey, metadataKey };
}
