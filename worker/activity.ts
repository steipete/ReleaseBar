import { repositoryRequest } from "./repository-request.js";
import { resolveOwnerType, slugOwner, validOwnerSlug } from "../scripts/lib/dashboard.js";
import type {
  ActivityRange,
  ApiQuota,
  OwnerActivityPayload,
  OwnerActivitySummary,
  RepoDetailActivityPayload,
} from "../src/types.js";
import { sha256Base64Url } from "./crypto.js";
import { auditGitHubFetch } from "./github-audit.js";
import { jsonResponse, workerFetch } from "./http.js";
import type { Env, ExecutionContext } from "./runtime.js";
import { gitHubRepositorySchema } from "./schemas.js";
import {
  activityEventsForCurrentRange,
  activityRepositories,
  activitySummaryEvents,
  activitySummaryInput,
  activitySummaryInstructions,
  activitySummaryModel,
  activitySummaryState,
  activityTotals,
  fetchOwnerActivityEvents,
  fetchRepoActivityEvents,
  filterForksOfOwner,
  activityAgeMs,
  ownerActivitySummaryCacheKey,
  ownerActivitySummaryOutputTokens,
  parseOwnerActivitySummaryText,
  polishActivitySummaryText,
  publicOwnerActivity,
  readOwnerActivity,
  readOwnerActivitySummary,
  readRepoActivity,
  repoActivityCacheKey,
  repoActivitySummaryCacheKey,
  unavailableActivitySummary,
  writeOwnerActivity,
  writeOwnerActivitySummary,
  writeRepoActivity,
} from "./activity-data.js";
import { bestInstallationToken } from "./auth-tokens.js";
import {
  activityRepositorySummaryLimit,
  activitySummaryPromptVersion,
  maxDisplayStaleMs,
} from "./config.js";
import {
  dashboardErrorMessage,
  errorMessage,
  errorStatus,
  retryAfterHeaders,
} from "./dashboard-cache.js";
import { acquireBuildLock } from "./dashboard-rebuild.js";
import { allowRequestRefresh, crawlerCacheOnlyResponse } from "./owner-metadata-write.js";
import { openAIOutputText } from "./release-summary.js";
import {
  activityCacheTtlMs,
  activityRangeFromUrl,
  activityRangeMs,
  detailGitHubJson,
  ownerActivityCacheKey,
} from "./repo-github.js";

async function summarizeOwnerActivity(
  payload: OwnerActivityPayload,
  env: Env,
): Promise<OwnerActivitySummary> {
  const model = activitySummaryModel(env);
  const input = activitySummaryInput(payload);
  if (!input.trim()) {
    return unavailableActivitySummary(model, null, "Not enough recent work to summarize.");
  }
  const inputHash = (await sha256Base64Url(input)).slice(0, 32);
  const eventsUsed = activitySummaryEvents(payload).length;
  if (!env.OPENAI_API_KEY) {
    return unavailableActivitySummary(
      model,
      inputHash,
      "AI activity summaries are not configured.",
    );
  }
  const response = await workerFetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.OPENAI_API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model,
      max_output_tokens: ownerActivitySummaryOutputTokens(payload.repositories.length),
      instructions: activitySummaryInstructions(true),
      text: {
        format: {
          type: "json_schema",
          name: "owner_activity_summary",
          strict: true,
          schema: {
            type: "object",
            properties: {
              summary: { type: "string", minLength: 1 },
              repositories: {
                type: "array",
                minItems: Math.min(payload.repositories.length, activityRepositorySummaryLimit),
                maxItems: Math.min(payload.repositories.length, activityRepositorySummaryLimit),
                items: {
                  type: "object",
                  properties: {
                    fullName: {
                      type: "string",
                      enum: payload.repositories
                        .slice(0, activityRepositorySummaryLimit)
                        .map((repository) => repository.fullName),
                    },
                    summary: { type: "string", minLength: 1 },
                  },
                  required: ["fullName", "summary"],
                  additionalProperties: false,
                },
              },
            },
            required: ["summary", "repositories"],
            additionalProperties: false,
          },
        },
      },
      input: [
        {
          role: "user",
          content: [
            {
              type: "input_text",
              text: [
                `Owner: @${payload.owner.login}`,
                `Owner type: ${payload.owner.type}`,
                `Range: ${payload.range}`,
                `Events included: ${eventsUsed}`,
                "",
                input,
              ].join("\n"),
            },
          ],
        },
      ],
    }),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      body && typeof body === "object" && "error" in body
        ? String((body as { error?: { message?: string } }).error?.message ?? "OpenAI API error")
        : `OpenAI API ${response.status}`;
    throw new Error(message);
  }
  const text = openAIOutputText(body);
  if (!text) throw new Error("OpenAI response did not include activity summary text");
  const parsed = parseOwnerActivitySummaryText(text, payload.repositories);
  if (!parsed) {
    throw new Error("OpenAI response did not include complete structured activity summaries");
  }
  const summary = {
    state: "ready",
    text: parsed.text,
    generatedAt: new Date().toISOString(),
    model,
    inputHash,
    eventsUsed,
    promptVersion: activitySummaryPromptVersion,
    repositories: parsed.repositories,
  } satisfies OwnerActivitySummary;
  await writeOwnerActivitySummary(
    env,
    ownerActivitySummaryCacheKey(payload.owner.login, payload.range, model, inputHash),
    summary,
  );
  return summary;
}

async function buildOwnerActivity(
  ownerSlug: string,
  range: ActivityRange,
  request: Request,
  env: Env,
): Promise<OwnerActivityPayload> {
  const requestToken = await bestInstallationToken(request, env, {
    owners: [ownerSlug],
    repos: [],
  }).catch(() => null);
  const token = requestToken?.token ?? env.GITHUB_TOKEN ?? null;
  const quotaSource = requestToken?.quotaSource ?? (env.GITHUB_TOKEN ? "shared" : "anonymous");
  const quotaAccount = requestToken?.quotaAccount ?? null;
  let quota: ApiQuota | undefined;
  const onQuota = (nextQuota: ApiQuota) => {
    quota = nextQuota;
  };
  const owner = await resolveOwnerType(ownerSlug, {
    token: token ?? undefined,
    fetch: auditGitHubFetch("owner-activity", quotaSource, quotaAccount, env),
  });
  if (!owner) {
    throw new Error(`owner not found: ${ownerSlug}`);
  }
  const since = Date.now() - activityRangeMs(range);
  const fetchedEvents = await fetchOwnerActivityEvents(
    owner,
    since,
    token,
    quotaSource,
    quotaAccount,
    onQuota,
    env,
  );
  const events = await filterForksOfOwner(
    owner,
    fetchedEvents,
    token,
    quotaSource,
    quotaAccount,
    onQuota,
    env,
  );
  const generatedAt = new Date().toISOString();
  const payload: OwnerActivityPayload = {
    owner,
    range,
    generatedAt,
    cache: {
      state: "fresh",
      stale: false,
      generatedAt,
      message: "public data only",
      ...(quota ? { quota } : {}),
    },
    totals: activityTotals(events),
    repositories: activityRepositories(events),
    events,
  };
  return {
    ...payload,
    summary: await activitySummaryState(payload, env),
  };
}

async function repoActivitySummaryState(
  payload: RepoDetailActivityPayload,
  env: Env,
): Promise<OwnerActivitySummary> {
  const model = activitySummaryModel(env);
  const input = activitySummaryInput(payload);
  if (!input.trim()) {
    return unavailableActivitySummary(model, null, "Not enough recent work to summarize.");
  }
  const inputHash = (await sha256Base64Url(input)).slice(0, 32);
  const eventsUsed = activitySummaryEvents(payload).length;
  const cacheKey = repoActivitySummaryCacheKey(payload.fullName, payload.range, model, inputHash);
  const cached = await readOwnerActivitySummary(env, cacheKey);
  if (cached?.state === "ready" && cached.promptVersion === activitySummaryPromptVersion) {
    return cached;
  }
  if (!env.OPENAI_API_KEY) {
    return unavailableActivitySummary(
      model,
      inputHash,
      "AI activity summaries are not configured.",
    );
  }
  return {
    state: "warming",
    text: null,
    generatedAt: null,
    model,
    inputHash,
    eventsUsed,
    promptVersion: activitySummaryPromptVersion,
    message: "Summarizing recent work.",
  };
}

async function summarizeRepoActivity(
  payload: RepoDetailActivityPayload,
  env: Env,
): Promise<OwnerActivitySummary> {
  const model = activitySummaryModel(env);
  const input = activitySummaryInput(payload);
  if (!input.trim()) {
    return unavailableActivitySummary(model, null, "Not enough recent work to summarize.");
  }
  const inputHash = (await sha256Base64Url(input)).slice(0, 32);
  const eventsUsed = activitySummaryEvents(payload).length;
  if (!env.OPENAI_API_KEY) {
    return unavailableActivitySummary(
      model,
      inputHash,
      "AI activity summaries are not configured.",
    );
  }
  const response = await workerFetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.OPENAI_API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model,
      max_output_tokens: 420,
      instructions: activitySummaryInstructions(),
      input: [
        {
          role: "user",
          content: [
            {
              type: "input_text",
              text: [
                `Repository: ${payload.fullName}`,
                `Range: ${payload.range}`,
                `Events included: ${eventsUsed}`,
                "",
                input,
              ].join("\n"),
            },
          ],
        },
      ],
    }),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      body && typeof body === "object" && "error" in body
        ? String((body as { error?: { message?: string } }).error?.message ?? "OpenAI API error")
        : `OpenAI API ${response.status}`;
    throw new Error(message);
  }
  const text = openAIOutputText(body);
  if (!text) throw new Error("OpenAI response did not include activity summary text");
  const summary = {
    state: "ready",
    text: polishActivitySummaryText(text),
    generatedAt: new Date().toISOString(),
    model,
    inputHash,
    eventsUsed,
    promptVersion: activitySummaryPromptVersion,
  } satisfies OwnerActivitySummary;
  await writeOwnerActivitySummary(
    env,
    repoActivitySummaryCacheKey(payload.fullName, payload.range, model, inputHash),
    summary,
  );
  return summary;
}

async function currentRepoActivity(
  payload: RepoDetailActivityPayload,
  env: Env,
): Promise<RepoDetailActivityPayload> {
  const events = activityEventsForCurrentRange(payload.events, payload.range);
  const current = {
    ...payload,
    totals: activityTotals(events),
    repositories: activityRepositories(events),
    events,
  };
  if (events.length === payload.events.length) return current;
  return {
    ...current,
    summary: await repoActivitySummaryState(current, env),
  };
}

async function buildRepoActivity(
  owner: string,
  repoName: string,
  range: ActivityRange,
  request: Request,
  env: Env,
): Promise<RepoDetailActivityPayload> {
  const fullName = `${slugOwner(owner)}/${repoName.toLowerCase()}`;
  const requestToken = await bestInstallationToken(request, env, {
    owners: [],
    repos: [fullName],
  }).catch(() => null);
  const token = requestToken?.token ?? env.GITHUB_TOKEN ?? null;
  const quotaSource = requestToken?.quotaSource ?? (env.GITHUB_TOKEN ? "shared" : "anonymous");
  const quotaAccount = requestToken?.quotaAccount ?? null;
  let quota: ApiQuota | undefined;
  const onQuota = (nextQuota: ApiQuota) => {
    quota = nextQuota;
  };
  const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`;
  const repo = await detailGitHubJson(
    path,
    gitHubRepositorySchema,
    "repository detail",
    token,
    quotaSource,
    quotaAccount,
    onQuota,
    undefined,
    undefined,
    env,
  );
  if (repo.private) {
    throw new Error("private repositories are not visible in public dashboards");
  }
  const since = Date.now() - activityRangeMs(range);
  const events = await fetchRepoActivityEvents(
    path,
    since,
    token,
    quotaSource,
    quotaAccount,
    onQuota,
    env,
  );
  const generatedAt = new Date().toISOString();
  const payload: RepoDetailActivityPayload = {
    fullName: repo.full_name,
    range,
    generatedAt,
    cache: {
      state: "fresh",
      stale: false,
      generatedAt,
      message: "public data only",
      ...(quota ? { quota } : {}),
    },
    totals: activityTotals(events),
    repositories: activityRepositories(events),
    events,
  };
  return {
    ...payload,
    summary: await repoActivitySummaryState(payload, env),
  };
}

type ActivityPayload = OwnerActivityPayload | RepoDetailActivityPayload;

function withActivityState(
  payload: ActivityPayload,
  state: ActivityPayload["cache"]["state"],
  message = payload.cache.message,
): ActivityPayload {
  return {
    ...payload,
    cache: {
      ...payload.cache,
      state,
      stale: state !== "fresh",
      ...(message ? { message } : {}),
    },
  };
}

function activitySummaryNeedsRefresh(payload: ActivityPayload | null, env: Env): boolean {
  const summary = payload?.summary;
  return (
    !!summary &&
    (summary.state === "warming" ||
      summary.promptVersion !== activitySummaryPromptVersion ||
      summary.model !== activitySummaryModel(env))
  );
}

function withPendingOwnerActivitySummary(
  payload: OwnerActivityPayload,
  env: Env,
): OwnerActivityPayload {
  const inputHash = payload.summary?.inputHash ?? null;
  return {
    ...payload,
    summary: {
      state: "warming",
      text: null,
      generatedAt: null,
      model: activitySummaryModel(env),
      inputHash,
      eventsUsed: activitySummaryEvents(payload).length,
      promptVersion: activitySummaryPromptVersion,
      message: "Summarizing recent work.",
    },
  };
}

async function refreshOwnerActivitySummary(
  key: string,
  payload: OwnerActivityPayload,
  env: Env,
): Promise<void> {
  if (!activitySummaryNeedsRefresh(payload, env)) return;
  const payloadInputHash = (await sha256Base64Url(activitySummaryInput(payload))).slice(0, 32);
  const lock = await acquireBuildLock(env, `${key}:summary`);
  if (!lock) return;
  try {
    const summary = await summarizeOwnerActivity(payload, env);
    const latest = await publicOwnerActivity(env, (await readOwnerActivity(env, key)) ?? payload);
    if (!latest) return;
    const latestInputHash = (await sha256Base64Url(activitySummaryInput(latest))).slice(0, 32);
    if (
      latest.owner.login.toLowerCase() !== payload.owner.login.toLowerCase() ||
      latest.range !== payload.range ||
      latestInputHash !== payloadInputHash ||
      (summary.inputHash !== null && latestInputHash !== summary.inputHash)
    ) {
      return;
    }
    await writeOwnerActivity(env, key, {
      ...latest,
      summary,
    });
  } catch (error) {
    const latest = await publicOwnerActivity(env, (await readOwnerActivity(env, key)) ?? payload);
    if (!latest) return;
    const latestInputHash = (await sha256Base64Url(activitySummaryInput(latest))).slice(0, 32);
    if (
      latest.owner.login.toLowerCase() !== payload.owner.login.toLowerCase() ||
      latest.range !== payload.range ||
      latestInputHash !== payloadInputHash
    ) {
      return;
    }
    await writeOwnerActivity(env, key, {
      ...latest,
      summary: {
        ...(latest.summary ?? payload.summary),
        state: "unavailable",
        text: null,
        generatedAt: null,
        model: activitySummaryModel(env),
        inputHash: payloadInputHash,
        eventsUsed: activitySummaryEvents(latest).length,
        promptVersion: activitySummaryPromptVersion,
        message: errorMessage(error),
      },
    });
  } finally {
    await lock.release();
  }
}

async function refreshOwnerActivity(
  key: string,
  ownerSlug: string,
  range: ActivityRange,
  request: Request,
  env: Env,
): Promise<void> {
  const lock = await acquireBuildLock(env, key);
  if (!lock) return;
  try {
    const payload = await publicOwnerActivity(
      env,
      await buildOwnerActivity(ownerSlug, range, request, env),
    );
    if (!payload) return;
    await writeOwnerActivity(env, key, payload);
    if (activitySummaryNeedsRefresh(payload, env)) {
      await refreshOwnerActivitySummary(key, payload, env);
    }
  } finally {
    await lock.release();
  }
}

export async function ownerActivityResponse(
  request: Request,
  env: Env,
  context: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  const ownerSlug = slugOwner(url.pathname.replace(/^\/api\//, "").split("/")[0] ?? "");
  if (!validOwnerSlug(ownerSlug)) {
    return jsonResponse({ error: "invalid owner" }, 400);
  }
  const range = activityRangeFromUrl(url);
  const key = ownerActivityCacheKey(ownerSlug, range);
  const rawCached = await readOwnerActivity(env, key);
  const cached = rawCached ? await publicOwnerActivity(env, rawCached) : null;
  const age = activityAgeMs(cached);
  const allowRefresh = allowRequestRefresh(request);
  if (cached && age < activityCacheTtlMs(range)) {
    const summaryNeedsRefresh = allowRefresh && activitySummaryNeedsRefresh(cached, env);
    if (summaryNeedsRefresh) {
      context.waitUntil(refreshOwnerActivitySummary(key, cached, env).catch(() => undefined));
    }
    const responsePayload = summaryNeedsRefresh
      ? withPendingOwnerActivitySummary(cached, env)
      : cached;
    return jsonResponse(responsePayload, responsePayload.summary?.state === "warming" ? 202 : 200, {
      "cache-control": "public, max-age=60, stale-while-revalidate=600",
    });
  }
  if (cached && age < maxDisplayStaleMs) {
    if (allowRefresh) {
      context.waitUntil(
        refreshOwnerActivity(key, ownerSlug, range, request, env).catch(() => undefined),
      );
    }
    return jsonResponse(
      withActivityState(
        cached,
        "stale",
        allowRefresh ? "showing cached work while refreshing" : "showing cached work",
      ),
      200,
      { "cache-control": "no-store" },
    );
  }
  if (!allowRefresh) {
    return crawlerCacheOnlyResponse("cached owner activity unavailable for crawler");
  }

  try {
    const payload = await publicOwnerActivity(
      env,
      await buildOwnerActivity(ownerSlug, range, request, env),
    );
    if (!payload) {
      throw new Error("repository privacy metadata unavailable");
    }
    await writeOwnerActivity(env, key, payload);
    if (allowRefresh && activitySummaryNeedsRefresh(payload, env)) {
      context.waitUntil(refreshOwnerActivitySummary(key, payload, env).catch(() => undefined));
    }
    return jsonResponse(payload, payload.summary?.state === "warming" ? 202 : 200, {
      "cache-control": "no-store",
    });
  } catch (error) {
    if (cached) {
      return jsonResponse(
        withActivityState(cached, "stale", dashboardErrorMessage(error)),
        200,
        retryAfterHeaders(error),
      );
    }
    return jsonResponse(
      { error: dashboardErrorMessage(error) },
      errorStatus(error),
      retryAfterHeaders(error),
    );
  }
}

async function refreshRepoActivitySummary(
  key: string,
  payload: RepoDetailActivityPayload,
  env: Env,
): Promise<void> {
  if (!activitySummaryNeedsRefresh(payload, env)) return;
  const payloadInputHash = (await sha256Base64Url(activitySummaryInput(payload))).slice(0, 32);
  const lock = await acquireBuildLock(env, `${key}:summary`);
  if (!lock) return;
  try {
    const summary = await summarizeRepoActivity(payload, env);
    const latest = await currentRepoActivity((await readRepoActivity(env, key)) ?? payload, env);
    const latestInputHash = (await sha256Base64Url(activitySummaryInput(latest))).slice(0, 32);
    if (
      latest.fullName.toLowerCase() !== payload.fullName.toLowerCase() ||
      latest.range !== payload.range ||
      latestInputHash !== payloadInputHash ||
      (summary.inputHash !== null && latestInputHash !== summary.inputHash)
    ) {
      return;
    }
    await writeRepoActivity(env, key, {
      ...latest,
      summary,
    });
  } catch (error) {
    const latest = await currentRepoActivity((await readRepoActivity(env, key)) ?? payload, env);
    const latestInputHash = (await sha256Base64Url(activitySummaryInput(latest))).slice(0, 32);
    if (
      latest.fullName.toLowerCase() !== payload.fullName.toLowerCase() ||
      latest.range !== payload.range ||
      latestInputHash !== payloadInputHash
    ) {
      return;
    }
    await writeRepoActivity(env, key, {
      ...latest,
      summary: {
        ...(latest.summary ?? payload.summary),
        state: "unavailable",
        text: null,
        generatedAt: null,
        model: activitySummaryModel(env),
        inputHash: payloadInputHash,
        eventsUsed: activitySummaryEvents(latest).length,
        promptVersion: activitySummaryPromptVersion,
        message: errorMessage(error),
      },
    });
  } finally {
    await lock.release();
  }
}

async function refreshRepoActivity(
  key: string,
  owner: string,
  repo: string,
  range: ActivityRange,
  request: Request,
  env: Env,
): Promise<void> {
  const lock = await acquireBuildLock(env, key);
  if (!lock) return;
  try {
    const payload = await buildRepoActivity(owner, repo, range, request, env);
    await writeRepoActivity(env, key, payload);
    if (activitySummaryNeedsRefresh(payload, env)) {
      await refreshRepoActivitySummary(key, payload, env);
    }
  } finally {
    await lock.release();
  }
}

export async function repoActivityResponse(
  request: Request,
  env: Env,
  context: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  const target = await repositoryRequest(url, env);
  if (target instanceof Response) return target;
  const { owner, repo, barrier } = target;
  const range = activityRangeFromUrl(url);
  const key = repoActivityCacheKey(owner, repo, range);
  const rawCached = barrier === "clear" ? await readRepoActivity(env, key) : null;
  const cached = rawCached ? await currentRepoActivity(rawCached, env) : null;
  const age = activityAgeMs(cached);
  const allowRefresh = allowRequestRefresh(request);
  if (cached && age < activityCacheTtlMs(range)) {
    if (allowRefresh && activitySummaryNeedsRefresh(cached, env)) {
      context.waitUntil(refreshRepoActivitySummary(key, cached, env).catch(() => undefined));
    }
    return jsonResponse(cached, cached.summary?.state === "warming" ? 202 : 200, {
      "cache-control": "public, max-age=60, stale-while-revalidate=600",
    });
  }
  if (cached && age < maxDisplayStaleMs) {
    if (allowRefresh) {
      context.waitUntil(
        refreshRepoActivity(key, owner, repo, range, request, env).catch(() => undefined),
      );
    }
    return jsonResponse(
      withActivityState(
        cached,
        "stale",
        allowRefresh ? "showing cached work while refreshing" : "showing cached work",
      ),
      200,
      { "cache-control": "no-store" },
    );
  }
  if (!allowRefresh) {
    return crawlerCacheOnlyResponse("cached repository activity unavailable for crawler");
  }

  try {
    const payload = await buildRepoActivity(owner, repo, range, request, env);
    await writeRepoActivity(env, key, payload);
    if (allowRefresh && activitySummaryNeedsRefresh(payload, env)) {
      context.waitUntil(refreshRepoActivitySummary(key, payload, env).catch(() => undefined));
    }
    return jsonResponse(payload, payload.summary?.state === "warming" ? 202 : 200, {
      "cache-control": "no-store",
    });
  } catch (error) {
    if (cached) {
      return jsonResponse(
        withActivityState(cached, "stale", dashboardErrorMessage(error)),
        200,
        retryAfterHeaders(error),
      );
    }
    return jsonResponse(
      { error: dashboardErrorMessage(error) },
      errorStatus(error),
      retryAfterHeaders(error),
    );
  }
}
