const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const packageJson = require("../package.json");
const { provisionRuntime } = require("./provision");
const {
  getRuntimeSourceDirectory,
  resolveRuntimeSourceDirectory,
  venvConsoleExecutable
} = require("./python-launcher");
const {
  createUpstreamMigrationPlan,
  executeUpstreamMigration,
  getDefaultNastechHome
} = require("./upstream-migration");
const { readUpstreamOwnership } = require("./upstream-ownership");

const packageRoot = path.resolve(__dirname, "..");
const npmRegistry = "https://registry.npmjs.org";
const canonicalPackageName = packageJson.nastechAgent?.canonicalNpmPackage || packageJson.name;

// Node refuses to spawn .cmd files without a shell (CVE-2024-27980), so on
// Windows npm is started through cmd.exe. Every argument passed here is a
// fixed token or a validated semver/package name.
function getNpmSpawnSpec(args, platform = process.platform, env = process.env) {
  if (platform === "win32") {
    return { command: env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", "npm", ...args] };
  }
  return { command: "npm", args: [...args] };
}

function runGit(args, options = {}) {
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "Never"
  };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  const result = spawnSync("git", args, {
    encoding: "utf8",
    env,
    windowsHide: true
  });
  if (result.status !== 0) return null;
  return options.trim === false ? result.stdout.replace(/\r?\n$/u, "") : result.stdout.trim();
}

function parseGitStatusPorcelain(output) {
  if (!output) return [];
  return output.split(/\r?\n/u).filter((line) => line.length > 0);
}

function isReleasePinned(runtimeReady, runtimeCommit, packagedCommit, runtimeDirtyPaths) {
  return Boolean(
    runtimeReady &&
    runtimeCommit === packagedCommit &&
    Array.isArray(runtimeDirtyPaths) &&
    runtimeDirtyPaths.length === 0
  );
}

// The release channel needs both the pinned source and npm's own dependency
// environment. Once upstream's package manager has recorded an environment
// for the checkout, or stamped it as self-managed, upstream decides what runs
// even when the commit still matches the npm Release.
function getRuntimeChannel(runtimeReady, releasePinned, upstreamManaged) {
  if (!runtimeReady) return "missing";
  return releasePinned && !upstreamManaged ? "npm-release" : "upstream-native";
}

function findNodeModulesOwner(startPath) {
  let current = path.resolve(startPath);
  while (true) {
    if (path.basename(current).toLowerCase() === "node_modules") {
      return path.dirname(current);
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function pathsReferToSameInstallLocation(left, right, platform = process.platform) {
  if (!left || !right) return false;
  return platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

// Node.js loads modules from their real path, while 'npm root --global' can
// report a path through a symlink (macOS /var -> /private/var, symlinked
// prefixes), so compare real paths.
function realPathOrSelf(target) {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return target;
  }
}

function detectInstallContext() {
  const npm = getNpmSpawnSpec(["root", "--global"]);
  const result = spawnSync(npm.command, npm.args, {
    encoding: "utf8",
    windowsHide: true
  });
  const globalRoot = result.status === 0 ? realPathOrSelf(path.resolve(result.stdout.trim())) : null;
  const packageParent = realPathOrSelf(path.dirname(packageRoot));
  const isGlobal = pathsReferToSameInstallLocation(packageParent, globalRoot);
  return {
    isGlobal,
    projectRoot: isGlobal ? null : findNodeModulesOwner(packageRoot)
  };
}

function getReleaseUpdateCommand() {
  return "nastech-npm update";
}

function getReleaseUpdateArgs(version, context = detectInstallContext(), packageName = canonicalPackageName) {
  parseSemver(version);
  const args = ["install"];
  if (context.isGlobal) args.push("--global");
  args.push("--registry", npmRegistry, `${packageName}@${version}`);
  return args;
}

function getAliasMigrationCommands(
  version,
  context,
  installedPackageName = packageJson.name,
  canonicalName = canonicalPackageName
) {
  if (installedPackageName === canonicalName) return null;
  const uninstallArgs = ["uninstall"];
  if (context.isGlobal) uninstallArgs.push("--global");
  uninstallArgs.push(installedPackageName);
  const installArgs = getReleaseUpdateArgs(version, context, canonicalName);
  return [
    `npm ${uninstallArgs.join(" ")}`,
    `npm ${installArgs.join(" ")}`
  ];
}

function assertReleaseUpdateAllowed(
  version,
  context,
  installedPackageName = packageJson.name,
  canonicalName = canonicalPackageName
) {
  const commands = getAliasMigrationCommands(version, context, installedPackageName, canonicalName);
  if (!commands) return;
  throw new Error(
    `${installedPackageName} is an alias for ${canonicalName} and cannot update automatically. ` +
    `Migrate manually:\n  ${commands.join("\n  ")}`
  );
}

function parseSemver(version) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(version);
  if (!match) throw new Error(`Invalid npm semver: ${version}`);
  return {
    core: match.slice(1, 4).map(Number),
    prerelease: match[4] ? match[4].split(".") : []
  };
}

function compareSemver(left, right) {
  const a = parseSemver(left);
  const b = parseSemver(right);
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index] !== b.core[index]) return a.core[index] > b.core[index] ? 1 : -1;
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    if (a.prerelease.length === b.prerelease.length) return 0;
    return a.prerelease.length === 0 ? 1 : -1;
  }
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const av = a.prerelease[index];
    const bv = b.prerelease[index];
    if (av === undefined || bv === undefined) return av === undefined ? -1 : 1;
    if (av === bv) continue;
    const an = /^\d+$/.test(av);
    const bn = /^\d+$/.test(bv);
    if (an && bn) return Number(av) > Number(bv) ? 1 : -1;
    if (an !== bn) return an ? -1 : 1;
    return av > bv ? 1 : -1;
  }
  return 0;
}

function readRuntimeStatus() {
  const sourceDirectory = getRuntimeSourceDirectory();
  const nastechHome = getDefaultNastechHome();
  const markerPath = path.join(packageRoot, ".nastech-agent-runtime.json");
  let marker = null;
  try {
    marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
  } catch {
    marker = null;
  }

  const runtimeCommit = runGit(["-C", sourceDirectory, "rev-parse", "HEAD"]);
  const branch = runGit(["-C", sourceDirectory, "branch", "--show-current"]);
  const dirty = runGit(
    ["-C", sourceDirectory, "status", "--porcelain", "--untracked-files=no"],
    { trim: false }
  );
  const runtimeDirtyPaths = dirty === null ? null : parseGitStatusPorcelain(dirty);
  const packagedCommit = packageJson.nastechAgent?.upstreamCommit || null;
  const runtimeReady = Boolean(runtimeCommit && marker);
  const releasePinned = isReleasePinned(
    runtimeReady,
    runtimeCommit,
    packagedCommit,
    runtimeDirtyPaths
  );
  const context = detectInstallContext();
  const venvDirectory = path.join(sourceDirectory, "venv");
  const ownership = readUpstreamOwnership(sourceDirectory, {
    isTracked: (file) => {
      const tracked = runGit(["-C", sourceDirectory, "ls-files", "--", file]);
      return tracked === null ? null : tracked !== "";
    }
  });
  const upstreamOwnsDependencies = ownership.dependenciesOwner === "upstream-pm";
  const runtimeChannel = getRuntimeChannel(
    runtimeReady,
    releasePinned,
    upstreamOwnsDependencies || ownership.selfManagedStamp
  );
  let dependenciesOwner = null;
  if (upstreamOwnsDependencies) dependenciesOwner = "upstream-pm";
  else if (runtimeReady) dependenciesOwner = "npm";

  return {
    installation: "npm",
    packageRoot,
    npmPackage: packageJson.name,
    npmVersion: packageJson.version,
    packagedRelease: packageJson.nastechAgent?.upstreamGitTag || null,
    packagedCommit,
    runtimeCommit,
    runtimeSourceDirectory: sourceDirectory,
    runtimeVenvDirectory: venvDirectory,
    runtimeBranch: branch || null,
    runtimeDirty: runtimeDirtyPaths === null ? null : runtimeDirtyPaths.length > 0,
    runtimeDirtyPaths,
    runtimeReady,
    runtimeChannel: releasePinned ? "npm-release" : runtimeReady ? "upstream-native" : "missing",
    runtimeModifiedByNativeUpdate: runtimeReady ? !releasePinned : null,
    nativeUpdateCommand: "nastech update",
    nativeCheckCommand: "nastech update --check",
    releaseUpdateCommand: getReleaseUpdateCommand(),
    releaseCheckCommand: "nastech-npm check",
    installMethodsCommand: "nastech-npm methods --json",
    nastechHome,
    upstreamHandoffTarget: path.join(nastechHome, "nastech-agent"),
    installScope: context.isGlobal ? "global" : "local"
  };
}

async function fetchLatestNpmVersion() {
  const encodedName = canonicalPackageName.startsWith("@")
    ? `@${encodeURIComponent(canonicalPackageName.slice(1))}`
    : encodeURIComponent(canonicalPackageName);
  const response = await fetch(`${npmRegistry}/${encodedName}`, {
    headers: {
      Accept: "application/vnd.npm.install-v1+json",
      "User-Agent": "nastech-agent-npm"
    },
    signal: AbortSignal.timeout(30_000)
  });
  if (!response.ok) {
    throw new Error(`npm registry returned HTTP ${response.status} ${response.statusText}`);
  }
  const metadata = await response.json();
  const latest = metadata["dist-tags"]?.latest;
  if (!latest) throw new Error("npm registry response does not contain the latest dist-tag");
  return latest;
}

function printStatus(status) {
  console.log(`npm package:       ${status.npmPackage}@${status.npmVersion} (${status.installScope})`);
  console.log(`packaged release:  ${status.packagedRelease} (${status.packagedCommit || "unknown"})`);
  console.log(`runtime commit:    ${status.runtimeCommit || "not installed"}`);
  console.log(`runtime source:    ${status.runtimeSourceDirectory}`);
  console.log(`NASTECH_HOME:       ${status.nastechHome}`);
  console.log(`runtime channel:   ${status.runtimeChannel}`);
  if (status.dependenciesOwner === "upstream-pm") {
    console.log(`dependencies:      upstream package manager (${status.dependencyEnvironment || "no environment recorded"})`);
    console.log(`upstream record:   ${status.upstreamInstallState}`);
  } else if (status.dependenciesOwner === "npm") {
    console.log(`dependencies:      npm package venv (${status.dependencyEnvironment})`);
  }
  if (status.upstreamSelfManagedStamp) {
    console.log(`install stamp:     ${status.upstreamInstallStamp.path} (updateMechanism: self, untracked)`);
  }
  console.log(`native update:     ${status.nativeUpdateCommand}`);
  console.log(`release update:    ${status.releaseUpdateCommand}`);
  if (status.dependencyRecordError) {
    console.log(`warning: ${status.dependencyRecordError}`);
  }
  if (status.dependenciesOwner === "upstream-pm") {
    console.log("note: upstream's package manager selects the dependency environment, not the npm package venv.");
  } else if (status.upstreamSelfManagedStamp) {
    console.log("note: the install stamp hands the checkout to upstream's package manager on its next launch.");
  }
  if (status.runtimeModifiedByNativeUpdate) {
    console.log("note: npm reinstall/update will return the runtime to the latest release-pinned build.");
  }
  if (status.runtimeChannel === "missing") {
    console.log("note: the runtime is not installed; run 'nastech-npm setup' (or start 'nastech', which sets it up on first launch).");
  }
}

function getInstallMethods() {
  return {
    recommendedForNpmUsers: "npm-isolated",
    methods: [
      {
        id: "npm-isolated",
        install: "npm install --global nastech-agent",
        projectInstall: "npm install nastech-agent",
        commands: "nastech, nastech-agent, nastech-npm",
        sourceLocation: "inside the installed npm package",
        updateOwner: "nastech update (rolling) or nastech-npm update (npm Release)",
        uninstall: "npm uninstall --global nastech-agent",
        projectUninstall: "npm uninstall nastech-agent"
      },
      {
        id: "upstream-managed",
        install: "official upstream installer",
        officialDocs: "https://github.com/NastechResearch/nastech-agent#quick-install",
        posixInstall: "curl -fsSL https://nastech-agent.nastechresearch.com/install.sh | bash",
        windowsInstall: "iex (irm https://nastech-agent.nastechresearch.com/install.ps1)",
        commands: "nastech, nastech-agent",
        sourceLocation: "$NASTECH_HOME/nastech-agent (user-scoped handoff target)",
        updateOwner: "nastech update",
        uninstall: "nastech uninstall",
        migrateFromNpm: "nastech-npm migrate upstream --yes"
      },
      {
        id: "manual-development",
        install: "follow the upstream contributing guide",
        officialDocs: "https://nastech-agent.nastechresearch.com/docs/developer-guide/contributing",
        commands: "checkout/venv entrypoints",
        sourceLocation: "developer-selected checkout with an external venv",
        updateOwner: "developer-managed Git and uv",
        uninstall: "remove the selected checkout and external venv",
        intendedFor: "contributors and CI, not ordinary npm users"
      }
    ]
  };
}

function printMethods() {
  console.log(`Nastech Agent installation methods

  npm-isolated (recommended when npm should own the deployment)
    global:     npm install --global nastech-agent
    project:    npm install nastech-agent
    update:     nastech update (rolling) or nastech-npm update (npm Release)
    uninstall:  matching global/project npm uninstall

  upstream-managed (official source layout and native ownership)
    handoff:    nastech-npm migrate upstream        # show the plan
                nastech-npm migrate upstream --yes  # install, verify, remove npm package
    direct:     https://github.com/NastechResearch/nastech-agent#quick-install
    update:     nastech update
    uninstall:  nastech uninstall

  manual-development
    follow upstream's contributing guide; Git and uv own the checkout/venv.

Do not run 'nastech uninstall' while npm owns the runtime. It can remove the
package-local checkout without uninstalling the npm package.`);
}

function printHelp(topic) {
  if (topic === "install" || topic === "methods") {
    printMethods();
    return;
  }
  if (topic === "update") {
    console.log(`Update commands

  nastech update --check  Check the upstream native rolling channel
  nastech update          Update the live checkout from upstream
  nastech-npm check       Check the npm Release channel
  nastech-npm update      Install/reset to the checked npm Release

Native rolling changes are replaced by the next npm Release update.`);
    return;
  }
  if (topic === "migrate") {
    console.log(`Upstream handoff

  nastech-npm migrate upstream
      Print the exact target, installer, and npm removal plan. No changes.

  nastech-npm migrate upstream --yes
      Run the pinned official installer non-interactively, verify its exact
      Release commit and venv command, uninstall this npm package, then re-run
      the release's official command publication stage so ownership is unambiguous.

The handoff uses the existing NASTECH_HOME (or its platform default), preserves
user data, and transfers command/update ownership to upstream. It is one-way;
the bridge does not keep two competing 'nastech' commands active.`);
    return;
  }
  if (topic === "uninstall") {
    console.log(`Uninstall ownership

  npm deployment:       npm uninstall --global nastech-agent
  project dependency:   npm uninstall nastech-agent
  upstream deployment:  nastech uninstall

Do not use upstream 'nastech uninstall' while npm owns the runtime.`);
    return;
  }
  console.log(`Usage: nastech-npm <command> [options]

Commands:
  status [--json]   Show the npm release and live upstream runtime state
  check [--json]    Check the npm registry release channel
  update            Update through npm and return to the release channel
  setup             Install or repair the isolated runtime (alias: provision)
  methods [--json]  List supported installation and ownership models
  migrate upstream  Show a one-way handoff plan; add --yes to execute it
  help [topic]       Show help (install, update, migrate, uninstall)

The native rolling channel remains available through 'nastech update'.
Run 'nastech-npm help install' before choosing a deployment model.`);
}

function printMigrationPlan(plan) {
  console.log(`Upstream handoff plan (no changes made)

  npm package:        ${plan.npmPackage}@${plan.npmVersion} (${plan.installScope})
  upstream release:   ${plan.upstreamRelease} (${plan.upstreamCommit})
  NASTECH_HOME:        ${plan.nastechHome}
  official checkout:  ${plan.installDirectory}
  npm-managed source: ${plan.npmManagedInstall ? "yes" : "no (execution will be refused)"}
  final owner:        upstream 'nastech update'

Execution will run the pinned upstream installer with setup/gateway prompts
disabled, verify the exact commit and venv command, and only then run:
  npm ${plan.npmUninstall.args.join(" ")}

It finishes by re-running the official command publication stage from the verified
external checkout, after npm has removed its own shims.

User configuration and state under NASTECH_HOME are preserved. Stop gateways,
agents, and Desktop first. Re-run with '--yes' to execute this one-way handoff.`);
}

function getUpdatedPackageRoot(context, packageName = canonicalPackageName) {
  if (context.isGlobal) return path.join(path.dirname(packageRoot), packageName);
  return path.join(context.projectRoot || process.cwd(), "node_modules", packageName);
}

function readInstalledPackage(root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  } catch {
    return null;
  }
}

function installedRuntimeIsReady(root, installedPackage, platform = process.platform) {
  const sourceDirectory = resolveRuntimeSourceDirectory(
    root,
    installedPackage.nastechAgent?.runtimeDirectory || "runtime/nastech-agent"
  );
  if (!fs.existsSync(venvConsoleExecutable(path.join(sourceDirectory, "venv"), "nastech", platform))) return false;
  try {
    const marker = JSON.parse(fs.readFileSync(path.join(root, ".nastech-agent-runtime.json"), "utf8"));
    return marker.npmVersion === installedPackage.version;
  } catch {
    return false;
  }
}

// npm <= 11 runs the new package's postinstall during 'npm install', so the
// runtime is already in place and this is a no-op. npm 12 blocks dependency
// install scripts by default and leaves only the shims, so run the freshly
// installed package's own installer directly. '--allow-scripts' is not used:
// npm 12 rejects that flag for project installs.
function ensureUpdatedRuntime(root, version, helpers = {}) {
  const installedPackage = readInstalledPackage(root);
  if (!installedPackage || installedPackage.version !== version) {
    console.warn(
      `npm finished, but ${canonicalPackageName}@${version} was not found at ${root}. ` +
      "If 'nastech' reports that the runtime is not ready, run 'nastech-npm setup'."
    );
    return 0;
  }
  if (installedRuntimeIsReady(root, installedPackage)) return 0;

  console.log("npm did not run the nastech-agent install script (npm 12 blocks dependency install scripts by default).");
  console.log("Setting up the isolated runtime directly (one-time download, usually 1-2 minutes)...");
  const result = (helpers.provisionRuntime || provisionRuntime)({
    packageRoot: root,
    postinstallScript: path.join(root, "scripts", "postinstall.js"),
    isReady: () => installedRuntimeIsReady(root, installedPackage),
    stdio: "inherit",
    onWait: () => console.log("Waiting for another Nastech Agent setup to finish...")
  });
  if (result.error || result.status !== 0) {
    console.error(`Runtime setup failed${result.error ? `: ${result.error}` : ` with exit code ${result.status}`}.`);
    console.error("Retry with 'nastech-npm setup'.");
    return result.status || 1;
  }
  return 0;
}

function applyReleaseUpdate(version, helpers = {}) {
  const context = (helpers.detectInstallContext || detectInstallContext)();
  assertReleaseUpdateAllowed(version, context);
  const npm = getNpmSpawnSpec(getReleaseUpdateArgs(version, context));
  const result = (helpers.spawnSync || spawnSync)(npm.command, npm.args, {
    cwd: context.projectRoot || process.cwd(),
    stdio: "inherit",
    windowsHide: false
  });
  if (result.error) {
    console.error(`Failed to start npm: ${result.error.message}`);
    return 1;
  }
  if (result.signal) {
    console.error(`npm was stopped by ${result.signal}.`);
    return 1;
  }
  if (result.status !== 0) return result.status ?? 1;
  return ensureUpdatedRuntime(getUpdatedPackageRoot(context), version, helpers);
}

function runSetup(helpers = {}) {
  const result = (helpers.provisionRuntime || provisionRuntime)({
    packageRoot: helpers.packageRoot || packageRoot,
    args: helpers.args,
    stdio: "inherit",
    onWait: (lock) => {
      console.log(`Waiting for another Nastech Agent setup to finish${lock?.pid ? ` (pid ${lock.pid})` : ""}...`);
    }
  });
  if (result.error) {
    console.error(`Unable to set up the Nastech Agent runtime: ${result.error}`);
    return result.status || 1;
  }
  return result.status;
}

async function runNpmChannel(args) {
  const command = args[0] || "status";
  const json = args.includes("--json");

  if (command === "help" || command === "--help" || command === "-h") {
    printHelp(args[1]);
    return;
  }
  if (command === "methods") {
    const methods = getInstallMethods();
    if (json) console.log(JSON.stringify(methods, null, 2));
    else printMethods();
    return;
  }
  if (command === "migrate") {
    if (args[1] !== "upstream") {
      console.error("Only 'nastech-npm migrate upstream' is supported.");
      printHelp("migrate");
      process.exitCode = 2;
      return;
    }
    const unsupported = args.slice(2).filter((arg) => !["--yes", "--json"].includes(arg));
    if (unsupported.length > 0) {
      console.error(`Unknown migration option: ${unsupported[0]}`);
      process.exitCode = 2;
      return;
    }
    const plan = createUpstreamMigrationPlan(detectInstallContext());
    if (!args.includes("--yes")) {
      if (json) console.log(JSON.stringify(plan, null, 2));
      else printMigrationPlan(plan);
      return;
    }
    if (json) {
      console.error("--json cannot be combined with --yes because execution streams installer output.");
      process.exitCode = 2;
      return;
    }
    try {
      console.log(`Preparing the upstream handoff to ${plan.installDirectory}...`);
      await executeUpstreamMigration(plan, {
        runtimeStatus: readRuntimeStatus(),
        runGit
      });
      console.log("Upstream handoff completed. Open a new terminal and run 'nastech --version'.");
    } catch (error) {
      console.error(`Unable to complete the upstream handoff: ${error.message}`);
      console.error("The npm package is kept unless the final npm uninstall had already started.");
      process.exitCode = 1;
    }
    return;
  }
  if (command === "setup" || command === "provision") {
    if (args.length > 1) {
      console.error(`Unknown setup option: ${args[1]}`);
      process.exitCode = 2;
      return;
    }
    process.exitCode = runSetup();
    return;
  }
  if (command === "status") {
    const status = readRuntimeStatus();
    if (json) console.log(JSON.stringify(status, null, 2));
    else printStatus(status);
    return;
  }
  if (command === "check") {
    try {
      const latestVersion = await fetchLatestNpmVersion();
      const comparison = compareSemver(latestVersion, packageJson.version);
      const result = {
        ...readRuntimeStatus(),
        latestNpmVersion: latestVersion,
        releaseUpdateAvailable: comparison > 0,
        localPackageAheadOfRegistry: comparison < 0
      };
      if (json) console.log(JSON.stringify(result, null, 2));
      else {
        printStatus(result);
        console.log(`latest npm:        ${latestVersion}`);
        if (result.releaseUpdateAvailable) console.log("release update available");
        else if (result.localPackageAheadOfRegistry) console.log("local package version is newer than the npm latest dist-tag");
        else console.log("npm release channel is up to date");
      }
    } catch (error) {
      console.error(`Unable to check the npm release channel: ${error.message}`);
      process.exitCode = 1;
    }
    return;
  }
  if (command === "update") {
    try {
      const latestVersion = await fetchLatestNpmVersion();
      if (compareSemver(latestVersion, packageJson.version) < 0) {
        throw new Error(`npm latest is ${latestVersion}, older than the installed ${packageJson.version}; refusing to downgrade`);
      }
      const comparison = compareSemver(latestVersion, packageJson.version);
      if (comparison > 0) {
        process.exitCode = applyReleaseUpdate(latestVersion);
      } else {
        const status = readRuntimeStatus();
        if (status.runtimeChannel === "npm-release") {
          console.log(`The npm release channel is already at ${packageJson.version}.`);
        } else {
          process.exitCode = runSetup({ args: ["--force-release"] });
        }
      }
    } catch (error) {
      console.error(`Unable to update through the npm release channel: ${error.message}`);
      process.exitCode = 1;
    }
    return;
  }

  console.error(`Unknown nastech-npm command: ${command}`);
  printHelp();
  process.exitCode = 2;
}

module.exports = {
  assertReleaseUpdateAllowed,
  applyReleaseUpdate,
  detectInstallContext,
  compareSemver,
  ensureUpdatedRuntime,
  fetchLatestNpmVersion,
  findNodeModulesOwner,
  getAliasMigrationCommands,
  getInstallMethods,
  getNpmSpawnSpec,
  getReleaseUpdateArgs,
  getReleaseUpdateCommand,
  getRuntimeChannel,
  getUpdatedPackageRoot,
  installedRuntimeIsReady,
  isReleasePinned,
  parseGitStatusPorcelain,
  pathsReferToSameInstallLocation,
  printHelp,
  readRuntimeStatus,
  runNpmChannel,
  runSetup
};
