const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  getDefaultNastechRoot,
  getInstallKey,
  getPlatformDefaultNastechHome,
  readUpstreamOwnership,
  reclaimNpmOwnership,
  resolveLikePython
} = require("../lib/upstream-ownership");

function tempDirectory(context) {
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nastech-ownership-")));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function rootFor(home, nastechHome, extraEnv = {}) {
  const env = { ...extraEnv };
  if (process.platform === "win32") env.LOCALAPPDATA = path.join(home, "AppData", "Local");
  if (nastechHome !== undefined) env.NASTECH_HOME = nastechHome;
  return getDefaultNastechRoot({ env, home });
}

function nativeHome(home) {
  return process.platform === "win32" ? path.join(home, "AppData", "Local", "nastech") : path.join(home, ".nastech");
}

test("uses the platform default Nastech home without NASTECH_HOME", () => {
  assert.equal(getPlatformDefaultNastechHome("linux", {}, "/home/user"), "/home/user/.nastech");
  assert.equal(getPlatformDefaultNastechHome("darwin", { NASTECH_DATA_DIR_SUFFIX: "-dev" }, "/Users/user"), "/Users/user/.nastech-dev");
  assert.equal(
    getPlatformDefaultNastechHome("win32", { LOCALAPPDATA: "D:\\Local" }, "C:\\Users\\user"),
    "D:\\Local\\nastech"
  );
  assert.equal(
    getPlatformDefaultNastechHome("win32", { LOCALAPPDATA: "  " }, "C:\\Users\\user"),
    "C:\\Users\\user\\AppData\\Local\\nastech"
  );
});

test("keeps the platform default root for a NASTECH_HOME inside it", (context) => {
  const home = tempDirectory(context);
  fs.mkdirSync(path.join(nativeHome(home), "profiles", "work"), { recursive: true });
  assert.equal(rootFor(home), nativeHome(home));
  assert.equal(rootFor(home, "   "), nativeHome(home));
  assert.equal(rootFor(home, nativeHome(home)), nativeHome(home));
  assert.equal(rootFor(home, path.join(nativeHome(home), "profiles", "work")), nativeHome(home));
  assert.equal(rootFor(home, path.join(nativeHome(home), "profiles", "not-created-yet")), nativeHome(home));
});

test("uses a NASTECH_HOME outside the platform default as the root", (context) => {
  const home = tempDirectory(context);
  const custom = path.join(home, "srv", "nastech-home");
  assert.equal(rootFor(home, custom), custom);
});

test("uses the grandparent of a profile NASTECH_HOME outside the platform default", (context) => {
  const home = tempDirectory(context);
  const customRoot = path.join(home, "srv", "nastech");
  assert.equal(rootFor(home, path.join(customRoot, "profiles", "work")), customRoot);
});

test("expands variables and the user home in NASTECH_HOME", (context) => {
  const home = tempDirectory(context);
  const homeVariable = process.platform === "win32" ? "USERPROFILE" : "HOME";
  assert.equal(rootFor(home, "$NASTECH_TEST_BASE/profiles/x", { NASTECH_TEST_BASE: path.join(home, "base") }), path.join(home, "base"));
  assert.equal(rootFor(home, "${NASTECH_TEST_BASE}", { NASTECH_TEST_BASE: path.join(home, "base") }), path.join(home, "base"));
  assert.equal(rootFor(home, "~/custom", { [homeVariable]: home }), path.join(home, "custom"));
});

test("treats NASTECH_HOME through a symlink to the default home as the default root", (context) => {
  const home = tempDirectory(context);
  fs.mkdirSync(nativeHome(home), { recursive: true });
  const link = path.join(home, "linked-home");
  try {
    fs.symlinkSync(nativeHome(home), link, "junction");
  } catch (error) {
    context.skip(`symlinks are unavailable: ${error.code}`);
    return;
  }
  assert.equal(rootFor(home, link), nativeHome(home));
});

test("derives the install key from the resolved checkout path", (context) => {
  const directory = tempDirectory(context);
  const checkout = path.join(directory, "runtime", "nastech-agent");
  fs.mkdirSync(checkout, { recursive: true });
  assert.match(getInstallKey(checkout), /^[0-9a-f]{16}$/u);
  assert.equal(getInstallKey(path.join(checkout, "..", "nastech-agent")), getInstallKey(checkout));
  assert.equal(resolveLikePython(path.join(checkout, "missing", "child")), path.join(checkout, "missing", "child"));
});

test("computes the same install key as upstream's Python implementation", (context) => {
  const probe = spawnSync("python", ["--version"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) {
    context.skip("Python is not available");
    return;
  }
  // os.tmpdir() is a symlink on macOS (/var -> /private/var) and an 8.3 short
  // path on some Windows runners; pass it unresolved so both sides resolve it.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "nastech-ownership-"));
  context.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const checkout = path.join(base, "Runtime", "nastech-agent");
  fs.mkdirSync(checkout, { recursive: true });
  const script = [
    "import hashlib, sys",
    "from pathlib import Path",
    "print(hashlib.sha256(str(Path(sys.argv[1]).resolve()).encode('utf-8')).hexdigest()[:16])"
  ].join("\n");
  const result = spawnSync("python", ["-c", script, checkout], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(getInstallKey(checkout), result.stdout.trim());
});

function createOwnedCheckout(context, facts) {
  const home = tempDirectory(context);
  const nastechHome = path.join(home, "nastech-home");
  const checkout = path.join(home, "prefix", "nastech-agent", "runtime", "nastech-agent");
  fs.mkdirSync(checkout, { recursive: true });
  const options = { env: { NASTECH_HOME: nastechHome, LOCALAPPDATA: path.join(home, "AppData", "Local") }, home };
  const stateDirectory = path.join(nastechHome, "installs", getInstallKey(checkout));
  if (facts !== undefined) {
    fs.mkdirSync(stateDirectory, { recursive: true });
    fs.writeFileSync(path.join(stateDirectory, "facts.json"), facts);
  }
  return { checkout, nastechHome, options, stateDirectory };
}

test("reports npm ownership when upstream has no record for the checkout", (context) => {
  const { checkout, nastechHome, options, stateDirectory } = createOwnedCheckout(context);
  const ownership = readUpstreamOwnership(checkout, options);
  assert.equal(ownership.nastechRoot, nastechHome);
  assert.equal(ownership.installStateDirectory, stateDirectory);
  assert.equal(ownership.dependenciesOwner, "npm");
  assert.equal(ownership.dependencyEnvironment, null);
  assert.equal(ownership.installStamp, null);
  assert.equal(ownership.selfManagedStamp, false);
});

test("reports the environment upstream's package manager selected", (context) => {
  const environment = "/home/user/.nastech/installs/key/environments/abc/venv";
  const { checkout, options } = createOwnedCheckout(
    context,
    `\uFEFF${JSON.stringify({ packages: { venv: { environment } }, schema: 1 })}`
  );
  const ownership = readUpstreamOwnership(checkout, options);
  assert.equal(ownership.dependenciesOwner, "upstream-pm");
  assert.equal(ownership.dependencyEnvironment, environment);
  assert.equal(ownership.factsError, null);
});

test("reports an unreadable upstream record instead of ignoring it", (context) => {
  const { checkout, options } = createOwnedCheckout(context, "{not json");
  const ownership = readUpstreamOwnership(checkout, options);
  assert.equal(ownership.dependenciesOwner, "upstream-pm");
  assert.equal(ownership.dependencyEnvironment, null);
  assert.match(ownership.factsError, /invalid .*facts\.json/u);
});

test("flags an untracked self-managed install stamp", (context) => {
  const { checkout, options } = createOwnedCheckout(context);
  fs.writeFileSync(path.join(checkout, "install-stamp.json"), JSON.stringify({ updateMechanism: "self" }));

  const untracked = readUpstreamOwnership(checkout, { ...options, isTracked: () => false });
  assert.equal(untracked.selfManagedStamp, true);
  assert.deepEqual(untracked.installStamp, {
    path: path.join(checkout, "install-stamp.json"),
    updateMechanism: "self",
    tracked: false
  });

  assert.equal(readUpstreamOwnership(checkout, { ...options, isTracked: () => true }).selfManagedStamp, false);

  fs.writeFileSync(path.join(checkout, "install-stamp.json"), JSON.stringify({ updateMechanism: "packaged" }));
  assert.equal(readUpstreamOwnership(checkout, { ...options, isTracked: () => false }).selfManagedStamp, false);
});

function quietLog() {
  const messages = [];
  return { messages, log: (line) => messages.push(line), warn: (line) => messages.push(`warn: ${line}`) };
}

test("reclaims only this checkout's upstream state and install stamp", (context) => {
  const { checkout, nastechHome, options, stateDirectory } = createOwnedCheckout(
    context,
    JSON.stringify({ packages: { venv: { environment: "x" } } })
  );
  fs.mkdirSync(path.join(stateDirectory, "environments", "abc", "venv"), { recursive: true });
  fs.writeFileSync(path.join(stateDirectory, "environments", "abc", "venv", "pyvenv.cfg"), "");
  const otherInstall = path.join(nastechHome, "installs", "0123456789abcdef");
  fs.mkdirSync(otherInstall, { recursive: true });
  fs.writeFileSync(path.join(otherInstall, "facts.json"), "{}");
  fs.mkdirSync(path.join(nastechHome, "tools", "python"), { recursive: true });
  fs.writeFileSync(path.join(nastechHome, "config.yaml"), "model: x\n");
  fs.writeFileSync(path.join(checkout, "install-stamp.json"), JSON.stringify({ updateMechanism: "self" }));
  fs.writeFileSync(path.join(checkout, "pyproject.toml"), "");

  const output = quietLog();
  const result = reclaimNpmOwnership(checkout, { ...options, isTracked: () => false, ...output });

  assert.deepEqual(result.failed, []);
  assert.equal(fs.existsSync(stateDirectory), false);
  assert.equal(fs.existsSync(path.join(checkout, "install-stamp.json")), false);
  assert.equal(fs.existsSync(path.join(checkout, "pyproject.toml")), true);
  assert.equal(fs.existsSync(path.join(otherInstall, "facts.json")), true);
  assert.equal(fs.existsSync(path.join(nastechHome, "tools", "python")), true);
  assert.equal(fs.existsSync(path.join(nastechHome, "config.yaml")), true);
  assert.deepEqual(result.removed, [
    path.join(checkout, "install-stamp.json"),
    path.join(stateDirectory, "facts.json"),
    stateDirectory
  ]);
  assert.ok(output.messages.some((line) => line.includes(stateDirectory)));
  assert.equal(readUpstreamOwnership(checkout, options).dependenciesOwner, "npm");
});

test("reclaim is a no-op without upstream state", (context) => {
  const { checkout, nastechHome, options } = createOwnedCheckout(context);
  fs.mkdirSync(nastechHome, { recursive: true });
  const output = quietLog();
  const result = reclaimNpmOwnership(checkout, { ...options, isTracked: () => false, ...output });
  assert.deepEqual(result, { removed: [], failed: [] });
  assert.deepEqual(output.messages, []);
  assert.deepEqual(fs.readdirSync(nastechHome), []);
});

test("reclaim keeps an install stamp that upstream tracks", (context) => {
  const { checkout, options } = createOwnedCheckout(context);
  fs.writeFileSync(path.join(checkout, "install-stamp.json"), JSON.stringify({ updateMechanism: "self" }));
  const result = reclaimNpmOwnership(checkout, { ...options, isTracked: () => true, ...quietLog() });
  assert.deepEqual(result.removed, []);
  assert.equal(fs.existsSync(path.join(checkout, "install-stamp.json")), true);
});

test("reclaim keeps an install stamp when git cannot say whether it is tracked", (context) => {
  const { checkout, options } = createOwnedCheckout(context);
  fs.writeFileSync(path.join(checkout, "install-stamp.json"), JSON.stringify({ updateMechanism: "self" }));
  const result = reclaimNpmOwnership(checkout, { ...options, isTracked: () => null, ...quietLog() });
  assert.deepEqual(result.removed, []);
  assert.equal(fs.existsSync(path.join(checkout, "install-stamp.json")), true);
});

test("reclaim refuses upstream state reached through a symbolic link", (context) => {
  const { checkout, nastechHome, options } = createOwnedCheckout(context);
  const elsewhere = path.join(path.dirname(nastechHome), "elsewhere");
  fs.mkdirSync(path.join(elsewhere, getInstallKey(checkout)), { recursive: true });
  fs.writeFileSync(path.join(elsewhere, getInstallKey(checkout), "facts.json"), "{}");
  fs.mkdirSync(nastechHome, { recursive: true });
  try {
    fs.symlinkSync(elsewhere, path.join(nastechHome, "installs"), "junction");
  } catch (error) {
    context.skip(`symlinks are unavailable: ${error.code}`);
    return;
  }
  const output = quietLog();
  const result = reclaimNpmOwnership(checkout, { ...options, isTracked: () => false, ...output });
  assert.equal(result.removed.length, 0);
  assert.equal(result.failed.length, 1);
  assert.equal(fs.existsSync(path.join(elsewhere, getInstallKey(checkout), "facts.json")), true);
  assert.ok(output.messages.some((line) => line.startsWith("warn: Refusing")));
});
