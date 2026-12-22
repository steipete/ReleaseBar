import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import worker from "../../../worker/index.js";
import { kvStore, signedJson } from "../dashboard-test-harness.js";

test("blank dashboard parameters fail before reading, scheduling or saving", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  const cache = kvStore();
  const get = t.mock.method(cache, "get");
  const put = t.mock.method(cache, "put");
  for (const [method, path, keys] of [
    [
      "GET",
      "/sample",
      "owners repos archived forks unreleased sort dir q lang filter tab dev range",
    ],
    ["GET", "/sample/activity", "range"],
    ["GET", "/", "period hotLang"],
    ["POST", "/api/sample", "owners repos archived forks unreleased sort dir"],
    ["GET", "/api/_discover", "lang period"],
    ["GET", "/api/sample/activity", "range"],
    ["GET", "/api/repos/sample/demo/activity", "range"],
    ["GET", "/api/repos/sample/demo/audience", "range"],
    ["POST", "/api/repos/sample/demo/audience/backfill", "force"],
    ["GET", "/api/admin/github-access", "hours"],
    ["HEAD", "/api/sample", "owners repos"],
  ] as const) {
    for (const key of keys.split(" ")) {
      const suffixes = ["", "=", "=+%09", "=ok&" + key + "="];
      if (key === "owners" || key === "repos") suffixes.push("=sample,+", "=,sample", "=@");
      for (const suffix of suffixes) {
        const request = new Request("https://release.bar" + path + "?" + key + suffix, { method });
        const response = await worker.fetch(
          request,
          { DASHBOARD_CACHE: cache },
          { waitUntil: () => assert.fail("unexpected refresh") },
        );
        assert.equal(response.status, 400, request.url);
        assert.equal(response.headers.get("cache-control"), "no-store");
        if (method !== "HEAD") assert.match(await response.text(), new RegExp(key));
      }
    }
  }
  assert.equal(get.mock.callCount() + put.mock.callCount() + fetch.mock.callCount(), 0);
});

test("unrelated query parameters leave schemas and assets alone", async () => {
  for (const path of [
    "/api/openapi.json?lang=",
    "/assets/app.js?owners=",
    "/sample/activity?lang=",
  ]) {
    const response = await worker.fetch(
      new Request("https://release.bar" + path),
      {
        ASSETS: { fetch: async () => new Response("asset") },
      },
      { waitUntil: () => undefined },
    );
    assert.equal(response.status, 200, path);
  }
});

test("invalid profile lists leave the previous default intact", async () => {
  const exp = Math.floor(Date.now() / 1000) + 600;
  const authCookie = await signedJson("fixture", { id: "profile", exp });
  const cache = kvStore({
    "auth:session:profile": JSON.stringify({
      user: {
        login: "sample",
        id: 1,
        name: null,
        url: "https://example.com",
        avatarUrl: "https://example.com",
      },
      accessToken: "synthetic",
      iat: exp - 600,
      exp,
    }),
  });
  const post = (body: unknown) =>
    worker.fetch(
      new Request("https://release.bar/api/profile/sample", {
        method: "POST",
        headers: { cookie: `rd_session=${authCookie}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { DASHBOARD_CACHE: cache, AUTH_COOKIE_SECRET: "fixture" },
      { waitUntil: () => undefined },
    );
  assert.equal((await post({ hiddenRepos: ["sample/demo"] })).status, 200);
  const original = await cache.get("profile:v1:sample");
  assert.ok(original);
  assert.equal((await post({})).status, 400);
  for (const key of ["includeOwners", "includeRepos", "hiddenOwners", "hiddenRepos"]) {
    for (const value of ["", "  ", null, [""], ["  "], [null], ["sample", ""]]) {
      const response = await post({ [key]: value });
      assert.equal(response.status, 400);
      assert.match(await response.text(), new RegExp(key));
    }
  }
  assert.equal(await cache.get("profile:v1:sample"), original);
  assert.equal((await post({ hiddenRepos: [] })).status, 200);
});

test("build help never reads the config and size checks work outside a checkout", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "releasebar-archive-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, args, { cwd, encoding: "utf8", timeout: 10000 });
  const help = run(fileURLToPath(new URL("../../build.js", import.meta.url)), "--help");
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /^Usage:/);
  const conflict = run(
    fileURLToPath(new URL("../../build.js", import.meta.url)),
    "--check",
    "--assets-only",
  );
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /--check.*--assets-only/);
  await mkdir(join(cwd, "scripts"));
  await copyFile("scripts/check-file-size.mjs", join(cwd, "scripts/check-file-size.mjs"));
  await mkdir(join(cwd, "node_modules"));
  const oversized = "line\n".repeat(1000);
  await writeFile(join(cwd, "node_modules", "generated.js"), oversized);
  assert.equal(run("scripts/check-file-size.mjs").status, 0);
  await writeFile(join(cwd, "scripts", "large.ts"), oversized);
  assert.match(run("scripts/check-file-size.mjs").stderr, /large.ts: 1000/);
});

test("static checks and builds reject blank sources before GitHub access", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "releasebar-build-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const entry = fileURLToPath(new URL("../../build.js", import.meta.url));
  await writeFile(
    join(cwd, "offline.cjs"),
    'global.fetch=async()=>{console.error("unexpected network");return Response.json([])}',
  );
  const owners = [{ login: "sample", type: "user" }];
  for (const [key, value] of [
    ["owners", [{ type: "user", login: " " }]],
    ["owners", undefined],
    ["owners", []],
    ["owners", [{ type: "", login: "sample" }]],
    ["includeRepos", [""]],
    ["excludeRepos", ["sample/demo", "  "]],
    ["includeForks", " "],
    ["includeArchived", ""],
    ["includeUnreleased", null],
  ] as const) {
    await writeFile(join(cwd, "releasebar.config.json"), JSON.stringify({ owners, [key]: value }));
    for (const args of [[], ["--check"]]) {
      const result = spawnSync(process.execPath, ["--require", "./offline.cjs", entry, ...args], {
        cwd,
        encoding: "utf8",
        timeout: 5000,
      });
      assert.equal(result.status, 1);
      assert.doesNotMatch(result.stderr, /unexpected network/);
      assert.match(result.stderr, new RegExp(key));
    }
  }
});
