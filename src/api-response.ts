export type RateLimitObserver = {
  noteGitHubRateLimit: (
    status: number | null,
    ...messages: Array<string | null | undefined>
  ) => void;
};

export async function fetchPayload(
  context: RateLimitObserver,
  apiPath: string,
  bypassCache: boolean,
): Promise<Response> {
  const response = !bypassCache
    ? await fetch(apiPath)
    : await fetch(`${apiPath}${apiPath.includes("?") ? "&" : "?"}v=${Date.now()}`, {
        cache: "no-store",
      });
  context.noteGitHubRateLimit(response.status);
  return response;
}
