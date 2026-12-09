import { describe, expect, it, vi } from "vitest";
import {
  classifyTarget,
  destinationBlocksClone,
  destinationFor,
  effectiveOwner,
  filterRepos,
  ghAvailability,
  githubCloneUrl,
  githubRepoRef,
  groupByOwner,
  highlightParts,
  joinPath,
  languageColor,
  normalizeRemote,
  pickerReduce,
  resolveCloneUrl,
  sameRemote,
  sourceKey,
  splitPath,
  suggestClonePath,
  visibleRepos,
  type Destination,
  type Picker,
} from "./cloneUtils";
import type { CloneProgress, CloneTarget, GhRepo, GhStatus, RemoteBranches } from "./types";

// Each test gets a fresh copy of the demo module for the same reason
// demo.test.ts does: `demo.ts` holds mutable module-scope state.
async function loadDemo() {
  vi.resetModules();
  const { demoInvoke } = await import("./demo");
  return demoInvoke;
}

type Invoke = Awaited<ReturnType<typeof loadDemo>>;

function ghStatus(demoInvoke: Invoke) {
  return demoInvoke<GhStatus>("gh_status", {});
}

function ghRepoList(demoInvoke: Invoke) {
  return demoInvoke<GhRepo[]>("gh_repo_list", {});
}

describe("cloneUtils.suggestClonePath", () => {
  it("joins the clone directory and the repo name from an https url", () => {
    expect(suggestClonePath("https://github.com/dillonco/kgit.git", "/Users/dillon/dev")).toBe(
      "/Users/dillon/dev/kgit",
    );
  });

  it("strips a trailing .git regardless of case", () => {
    expect(suggestClonePath("https://github.com/dillonco/kgit.GIT", "/dev")).toBe("/dev/kgit");
  });

  it("handles the scp-like ssh form", () => {
    expect(suggestClonePath("git@github.com:dillonco/kgit.git", "/dev")).toBe("/dev/kgit");
  });

  it("handles a url with no .git suffix", () => {
    expect(suggestClonePath("https://github.com/dillonco/kgit", "/dev")).toBe("/dev/kgit");
  });

  it("tolerates a trailing slash on the clone directory", () => {
    expect(suggestClonePath("https://github.com/dillonco/kgit.git", "/dev/")).toBe("/dev/kgit");
  });

  it("tolerates a trailing slash on the url", () => {
    expect(suggestClonePath("https://github.com/dillonco/kgit/", "/dev")).toBe("/dev/kgit");
  });

  it("falls back to 'repo' for an empty url", () => {
    expect(suggestClonePath("", "/dev")).toBe("/dev/repo");
  });
});

describe("cloneUtils.githubRepoRef", () => {
  it.each([
    ["dillonco/kgit", "dillonco/kgit"],
    ["github.com/dillonco/kgit", "dillonco/kgit"],
    ["https://github.com/dillonco/kgit.git", "dillonco/kgit"],
    ["https://github.com/dillonco/kgit/tree/main/src", "dillonco/kgit"],
    ["git@github.com:dillonco/kgit.git", "dillonco/kgit"],
    ["ssh://git@github.com/dillonco/kgit", "dillonco/kgit"],
    ["https://github.com/dillonco/my.repo", "dillonco/my.repo"],
  ])("reads %s", (input, expected) => {
    expect(githubRepoRef(input)).toBe(expected);
  });

  it.each(["kgit", "https://gitlab.com/a/b", "/Users/me/repo", "a/b/c", ""])("rejects %s", (input) => {
    expect(githubRepoRef(input)).toBeNull();
  });
});

describe("cloneUtils.resolveCloneUrl", () => {
  it("expands shorthand using the gh protocol", () => {
    expect(resolveCloneUrl("o/r", "https")).toBe("https://github.com/o/r.git");
    expect(resolveCloneUrl("github.com/o/r", "ssh")).toBe("git@github.com:o/r.git");
    expect(githubCloneUrl("o/r", undefined)).toBe("https://github.com/o/r.git");
  });

  it("passes real URLs and local paths through untouched", () => {
    for (const url of [
      "https://gitlab.com/a/b.git",
      "https://github.com/o/r",
      "git@github.com:o/r.git",
      "/srv/git/r.git",
      "~/src/r",
      "file:///srv/r",
    ]) {
      expect(resolveCloneUrl(url, "ssh")).toBe(url);
    }
  });
});

describe("cloneUtils.normalizeRemote", () => {
  it("treats ssh and https forms of one repository as the same remote", () => {
    expect(normalizeRemote("git@github.com:Owner/Repo.git")).toBe("github.com/owner/repo");
    expect(sameRemote("git@github.com:o/r.git", "https://github.com/o/r")).toBe(true);
    expect(sameRemote("ssh://git@github.com:22/o/r.git", "https://user@github.com/o/r/")).toBe(true);
    expect(sameRemote("https://github.com/o/r", "https://github.com/o/other")).toBe(false);
    expect(sameRemote("", "")).toBe(false);
  });
});

describe("cloneUtils display helpers", () => {
  it("highlights the first case-insensitive match", () => {
    expect(highlightParts("data-Layer", "lay")).toEqual([
      { text: "data-", match: false },
      { text: "Lay", match: true },
      { text: "er", match: false },
    ]);
    expect(highlightParts("kgit", "")).toEqual([{ text: "kgit", match: false }]);
    expect(highlightParts("kgit", "zz")).toEqual([{ text: "kgit", match: false }]);
  });

  it("colours known languages and greys unknown ones", () => {
    expect(languageColor("Rust")).toBe("#dea584");
    expect(languageColor("Brainfuck")).toBe("#8b93a0");
    expect(languageColor(null)).toBe("#8b93a0");
  });
});

describe("cloneUtils paths", () => {
  it("splits and joins parent and folder name", () => {
    expect(splitPath("/Users/me/dev/kgit/")).toEqual({ parent: "/Users/me/dev", name: "kgit" });
    expect(splitPath("/kgit")).toEqual({ parent: "/", name: "kgit" });
    expect(joinPath("~/dev/", "kgit")).toBe("~/dev/kgit");
    expect(joinPath("/dev", "")).toBe("");
  });
});

describe("cloneUtils.filterRepos", () => {
  const repo = (nameWithOwner: string, extra: Partial<GhRepo> = {}): GhRepo => ({
    name: nameWithOwner.split("/")[1],
    nameWithOwner,
    owner: nameWithOwner.split("/")[0],
    isPrivate: false,
    isFork: false,
    isArchived: false,
    url: `https://github.com/${nameWithOwner}`,
    sshUrl: `git@github.com:${nameWithOwner}.git`,
    ...extra,
  });
  const repos = [repo("a/kgit"), repo("a/kgit-plugins"), repo("b/tools", { description: "Git helpers", language: "Go" })];

  it("matches across owner/name, description and exact language", () => {
    expect(filterRepos(repos, "a/kg").map((r) => r.name)).toEqual(["kgit", "kgit-plugins"]);
    expect(filterRepos(repos, "helpers").map((r) => r.name)).toEqual(["tools"]);
    expect(filterRepos(repos, "go").map((r) => r.name)).toEqual(["tools"]);
  });

  it("narrows a pasted URL to its exact repository", () => {
    expect(filterRepos(repos, "https://github.com/a/kgit").map((r) => r.nameWithOwner)).toEqual(["a/kgit"]);
  });

  it("groups by owner with the signed-in account first", () => {
    const groups = groupByOwner([repo("zed/x"), repo("b/tools"), repo("me/one"), repo("b/more")], "me");
    expect(groups.map((group) => group.owner)).toEqual(["me", "b", "zed"]);
    expect(groups[1].repos.map((r) => r.name)).toEqual(["tools", "more"]);
  });
});

describe("demo backend: gh_status / gh_repo_list", () => {
  it("reports installed and authenticated with a seeded login", async () => {
    const demoInvoke = await loadDemo();
    const status = await ghStatus(demoInvoke);
    expect(status.installed).toBe(true);
    expect(status.authenticated).toBe(true);
    expect(status.login).toBe("christine");
    expect(status.message).toBeFalsy();
  });

  it("lists the seeded repositories", async () => {
    const demoInvoke = await loadDemo();
    const repos = await ghRepoList(demoInvoke);
    expect(repos.length).toBeGreaterThanOrEqual(6);
    expect(repos.some((repo) => repo.name === "kgit")).toBe(true);
  });

  it("includes organization repositories alongside the user's own", async () => {
    const demoInvoke = await loadDemo();
    const owners = new Set((await ghRepoList(demoInvoke)).map((repo) => repo.owner));
    expect(owners.has("christine")).toBe(true);
    expect(owners.has("octo-org")).toBe(true);
  });

  it("looks up a fork's parent", async () => {
    const demoInvoke = await loadDemo();
    expect(await demoInvoke("gh_repo_parent", { nameWithOwner: "christine/dotfiles" })).toBe("shell-guild/dotfiles");
    expect(await demoInvoke("gh_repo_parent", { nameWithOwner: "christine/kgit" })).toBeNull();
  });
});

describe("demo backend: clone", () => {
  it("lists remote branches with the default first", async () => {
    const demoInvoke = await loadDemo();
    const result = await demoInvoke<RemoteBranches>("list_remote_branches", { url: "https://github.com/northwind/infra" });
    expect(result.defaultBranch).toBe("trunk");
    expect(result.branches[0]).toBe("trunk");
  });

  it("reports an existing checkout and a free path", async () => {
    const demoInvoke = await loadDemo();
    const taken = await demoInvoke<CloneTarget>("inspect_clone_target", { path: "/dev/kgit" });
    expect(taken.isRepo).toBe(true);
    const free = await demoInvoke<CloneTarget>("inspect_clone_target", { path: "/dev/brand-new" });
    expect(free.exists).toBe(false);
    const found = await demoInvoke<string[]>("existing_checkouts", { paths: ["/dev/kgit", "/dev/waas"] });
    expect(found).toEqual(["/dev/kgit"]);
  });

  it("streams progress and can be cancelled", async () => {
    vi.useFakeTimers();
    try {
      vi.resetModules();
      const { demoClone, demoInvoke } = await import("./demo");
      const updates: CloneProgress[] = [];
      const pending = demoClone({ url: "o/r", path: "/dev/r" }, (update) => updates.push(update));
      const settled = pending.catch((err: Error) => err.message);
      await vi.advanceTimersByTimeAsync(500);
      expect(updates.length).toBeGreaterThan(2);
      expect(await demoInvoke<boolean>("cancel_clone", {})).toBe(true);
      expect(await settled).toBe("Clone cancelled.");
      expect(await demoInvoke<boolean>("cancel_clone", {})).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("cloneUtils.classifyTarget", () => {
  const url = "https://github.com/o/r.git";
  const target = (extra: Partial<CloneTarget>): CloneTarget => ({
    path: "/Users/me/dev/r",
    exists: true,
    isDir: true,
    isEmpty: false,
    isRepo: false,
    originUrl: null,
    ...extra,
  });

  it("a missing folder is free", () => {
    expect(classifyTarget(target({ exists: false, isDir: false }), "/dev/r", url)).toEqual({ kind: "free", path: "/dev/r" });
  });

  it("an empty folder is free", () => {
    expect(classifyTarget(target({ isEmpty: true }), "/dev/r", url).kind).toBe("free");
  });

  it("a checkout of the same repository is sameRepo", () => {
    expect(classifyTarget(target({ isRepo: true, originUrl: "git@github.com:o/r.git" }), "/dev/r", url)).toEqual({
      kind: "sameRepo",
      path: "/dev/r",
      resolvedPath: "/Users/me/dev/r",
    });
  });

  it("a checkout of another repository is otherRepo", () => {
    expect(classifyTarget(target({ isRepo: true, originUrl: "https://github.com/o/other" }), "/dev/r", url).kind).toBe(
      "otherRepo",
    );
  });

  it("a non-empty folder or a file is occupied", () => {
    expect(classifyTarget(target({}), "/dev/r", url).kind).toBe("occupied");
    expect(classifyTarget(target({ isDir: false }), "/dev/r", url).kind).toBe("occupied");
  });

  it("a failed check is unknown, a pending one is checking, no path is none", () => {
    expect(destinationFor("/dev/r", { path: "/dev/r", result: { status: "error", error: "denied" } }, url)).toEqual({
      kind: "unknown",
      path: "/dev/r",
    });
    expect(destinationFor("/dev/r", { path: "/dev/r", result: { status: "loading" } }, url).kind).toBe("checking");
    // A result for the previous path never describes the new one.
    expect(destinationFor("/dev/s", { path: "/dev/r", result: { status: "ready", data: target({}) } }, url).kind).toBe(
      "checking",
    );
    expect(destinationFor("", { path: "", result: { status: "idle" } }, url)).toEqual({ kind: "none" });
  });

  it("~ paths open by their resolved path", () => {
    const destination = classifyTarget(
      target({ path: "/Users/me/dev/r", isRepo: true, originUrl: "https://github.com/o/r" }),
      "~/dev/r",
      url,
    );
    expect(destination).toEqual({ kind: "sameRepo", path: "~/dev/r", resolvedPath: "/Users/me/dev/r" });
  });

  it("checking blocks cloning, unknown does not", () => {
    const blocks = (destination: Destination) => destinationBlocksClone(destination);
    expect(blocks({ kind: "checking", path: "/a" })).toBe(true);
    expect(blocks({ kind: "otherRepo", path: "/a" })).toBe(true);
    expect(blocks({ kind: "occupied", path: "/a" })).toBe(true);
    expect(blocks({ kind: "unknown", path: "/a" })).toBe(false);
    expect(blocks({ kind: "free", path: "/a" })).toBe(false);
    expect(blocks({ kind: "none" })).toBe(false);
  });
});

describe("cloneUtils.ghAvailability", () => {
  const base: GhStatus = { installed: true, authenticated: true, login: "me", host: "github.com", protocol: "https" };

  it("reads installed, signed in, and the message", () => {
    expect(ghAvailability(base)).toEqual({ kind: "ready", status: base });
    expect(ghAvailability({ ...base, installed: false, authenticated: false, message: "no gh" })).toEqual({
      kind: "notInstalled",
      message: "no gh",
    });
    expect(ghAvailability({ ...base, authenticated: false })).toEqual({ kind: "notSignedIn", message: "" });
  });
});

describe("cloneUtils.effectiveOwner", () => {
  const owners = [{ owner: "me" }, { owner: "org" }];

  it("keeps an owner that is still listed", () => {
    expect(effectiveOwner("org", owners)).toBe("org");
  });

  it("falls back to all owners when a refresh dropped the owner", () => {
    expect(effectiveOwner("gone", owners)).toBe("");
    expect(effectiveOwner("org", [])).toBe("");
  });

  it("all owners stays all owners", () => {
    expect(effectiveOwner("", owners)).toBe("");
  });

  it("filters by the effective owner, so a dropped owner still lists every repository", () => {
    const repos = [
      { owner: "me", name: "a", nameWithOwner: "me/a" },
      { owner: "org", name: "b", nameWithOwner: "org/b" },
    ] as GhRepo[];
    const listed = groupByOwner(repos, "me").map((group) => ({ owner: group.owner }));
    const keys = visibleRepos(repos, "me", effectiveOwner("gone", listed), "").map((repo) => repo.nameWithOwner);
    expect(keys).toEqual(["me/a", "org/b"]);
  });
});

describe("cloneUtils.pickerReduce", () => {
  const repo = (nameWithOwner: string): GhRepo => ({
    name: nameWithOwner.split("/")[1],
    nameWithOwner,
    owner: nameWithOwner.split("/")[0],
    isPrivate: false,
    isFork: false,
    isArchived: false,
    url: `https://github.com/${nameWithOwner}`,
    sshUrl: `git@github.com:${nameWithOwner}.git`,
  });
  const repos = [repo("me/alpha"), repo("me/beta"), repo("me/gamma"), repo("org/beta-tools")];
  const keysFor = (list: GhRepo[], owner: string, query: string) =>
    visibleRepos(list, "me", owner, query).map((entry) => entry.nameWithOwner);
  const open = (query: string, selectedKey: string | null, list = repos) =>
    pickerReduce({ open: false }, { type: "opened", query, owner: "", selectedKey }, keysFor(list, "", query));

  it("type-to-search starts on the first match", () => {
    const picker = open("beta", "me/gamma");
    expect(picker).toEqual({ open: true, query: "beta", owner: "", activeKey: "me/beta" });
  });

  it("opening without typing starts on the selected repository", () => {
    expect(open("", "me/gamma")).toMatchObject({ activeKey: "me/gamma" });
    expect(open("", "gone/repo")).toMatchObject({ activeKey: "me/alpha" });
  });

  it("the cursor follows its repo when the list refreshes", () => {
    const picker = open("", "me/beta");
    // A refresh puts a new repository at the top.
    const refreshed = [repo("me/new"), ...repos];
    const next = pickerReduce(picker, { type: "listChanged" }, keysFor(refreshed, "", ""));
    expect(next).toBe(picker);
    expect((next as Extract<Picker, { open: true }>).activeKey).toBe("me/beta");
  });

  it("the cursor falls back to the first row when its repo is filtered out", () => {
    const picker = open("", "me/gamma");
    const next = pickerReduce(picker, { type: "listChanged" }, keysFor(repos, "org", ""));
    expect(next).toMatchObject({ activeKey: "org/beta-tools" });
    expect(pickerReduce(picker, { type: "listChanged" }, [])).toMatchObject({ activeKey: null });
  });

  it("moving clamps at both ends", () => {
    const keys = keysFor(repos, "", "");
    let picker = open("", null);
    picker = pickerReduce(picker, { type: "moved", delta: -1 }, keys);
    expect(picker).toMatchObject({ activeKey: keys[0] });
    picker = pickerReduce(picker, { type: "moved", delta: 8 }, keys);
    expect(picker).toMatchObject({ activeKey: keys[keys.length - 1] });
    picker = pickerReduce(picker, { type: "moved", delta: 1 }, keys);
    expect(picker).toMatchObject({ activeKey: keys[keys.length - 1] });
    picker = pickerReduce(picker, { type: "moved", delta: -2 }, keys);
    expect(picker).toMatchObject({ activeKey: keys[keys.length - 3] });
  });

  it("typing and choosing an owner restart at the first row; closing forgets the cursor", () => {
    let picker = open("", "me/gamma");
    picker = pickerReduce(picker, { type: "queryChanged", query: "a" }, keysFor(repos, "", "a"));
    expect(picker).toMatchObject({ query: "a", activeKey: "me/alpha" });
    picker = pickerReduce(picker, { type: "ownerChanged", owner: "org" }, keysFor(repos, "org", "a"));
    expect(picker).toMatchObject({ owner: "org", activeKey: "org/beta-tools" });
    picker = pickerReduce(picker, { type: "hovered", key: "me/alpha" }, keysFor(repos, "org", "a"));
    expect(picker).toMatchObject({ activeKey: "org/beta-tools" });
    expect(pickerReduce(picker, { type: "closed" }, [])).toEqual({ open: false });
  });
});

describe("cloneUtils.sourceKey", () => {
  it("the same repo over https and ssh is one source", () => {
    expect(sourceKey("url", null, "https://github.com/o/r.git")).toBe(sourceKey("url", null, "git@github.com:o/r.git"));
    const picked = repo("o/r");
    expect(sourceKey("github", picked, picked.url)).toBe(sourceKey("github", picked, picked.sshUrl));
  });

  it("different repositories and an empty source differ", () => {
    expect(sourceKey("url", null, "https://github.com/o/r")).not.toBe(sourceKey("url", null, "https://github.com/o/s"));
    expect(sourceKey("url", null, "  ")).toBe("");
    expect(sourceKey("github", null, "")).toBe("");
  });

  function repo(nameWithOwner: string): GhRepo {
    return {
      name: nameWithOwner.split("/")[1],
      nameWithOwner,
      owner: nameWithOwner.split("/")[0],
      isPrivate: false,
      isFork: false,
      isArchived: false,
      url: `https://github.com/${nameWithOwner}`,
      sshUrl: `git@github.com:${nameWithOwner}.git`,
    };
  }
});
