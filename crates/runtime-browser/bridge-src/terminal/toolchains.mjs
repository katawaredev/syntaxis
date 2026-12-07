import { unzipSync } from "fflate";
import manifest from "../../../../package.json" with { type: "json" };

export const TOOLCHAINS = {
  git: { label: "Git", packages: ["git"], repositories: ["main"] },
  node: {
    label: "Node.js and npm",
    packages: ["nodejs", "npm"],
    repositories: ["main", "community"],
  },
  python: {
    label: "Python and pip",
    packages: ["python3", "py3-pip"],
    repositories: ["main", "community"],
  },
};
export const APK_ARCH = "aarch64";
export const APK_INDEX = "APKINDEX.tar.gz";
export const MAX_TOOLCHAIN_BYTES = 64 * 1024 * 1024;
const APK_ENTRY = /^(main|community)\/aarch64\/(APKINDEX\.tar\.gz|[a-zA-Z0-9_.+-]+\.apk)$/;

const commandFallbacks = {
  node: ["node", "npm", "npx", "node-gyp"],
  python: ["python", "python3", "pip", "pip3"],
  pi: ["pi"],
};
const piVersion = manifest.devDependencies["@earendil-works/pi-coding-agent"];
export const piPrefix = `/home/user/.local/share/syntaxis-pi/versions/${piVersion}`;
const terminalHelp = `Syntaxis Browser terminal
Alpine Linux (ARM64)

Tools
  git --version     Git is included.
  node -v           Installs Node.js and npm on first use.
  python3 -V        Installs Python and pip on first use.
  pi --version      Installs the Pi coding agent on first use.
  syntaxis-install --help   See bundled tools.

Networking
  Downloads and Git remotes use the default Wisp relay when available.
  To use a custom relay, open Network settings, save its URL, and reload.
  With a relay, try sudo apk add jq. Mise is available
  from Alpine's community repository.

Files
  /workspace is shared with the editor.
  Run npm install in /workspace to install dependencies for this Linux guest.
  Guest node_modules persists separately from the device's node_modules.
  If you create package.json in this terminal, run syntaxis-node-deps first.
  Use /home/user for symlinks and hard links.
  Files there live on the guest disk outside the editor.
  Installed tools persist. Reload ends running processes.

Run command help for shell built-ins.
https://github.com/katawaredev/syntaxis/blob/master/docs/browser-unkernel.md
`;

async function registerToolchainFallbacks(vm, toolchain) {
  const profiles = toolchain
    ? [[toolchain, commandFallbacks[toolchain]]]
    : Object.entries(commandFallbacks);
  const commands = profiles.flatMap(([profile, names]) =>
    names.flatMap((name) => [profile, name, `${profile === "pi" ? piPrefix : "/usr"}/bin/${name}`]),
  );
  const setup = String.raw`
set -eu
[ -d /usr/lib/kw/bin ] || exit 0
temp=
trap 'if [ -n "$temp" ]; then rm -f "$temp"; fi' EXIT
while [ "$#" -gt 0 ]; do
  profile=$1
  name=$2
  binary=$3
  shift 3
  # Unkernel looks here after package binaries and user-installed tools.
  path=/usr/lib/kw/bin/$name
  if [ -L "$path" ]; then
    old_binary=$(readlink "$path")
    case "$old_binary" in
      ../shim) ;;
      "$binary")
        if [ -x "$binary" ]; then continue; fi
        ;;
      /home/user/.local/share/syntaxis-pi/bin/pi|/home/user/.local/share/syntaxis-pi/versions/*/bin/pi)
        [ "$profile" = pi ] || continue
        ;;
      *) continue ;;
    esac
  elif [ -e "$path" ]; then
    grep -qxF '# Syntaxis browser toolchain fallback' "$path" || continue
    if [ ! -x "$binary" ] && grep -qxF "exec $binary \"\$@\"" "$path"; then
      continue
    fi
  fi
  temp=$(mktemp "$path.XXXXXX")
  if [ -x "$binary" ]; then
    # Existing shells can have the fallback path cached.
    ln -sf "$binary" "$temp"
  else
    printf '%s\n' '#!/bin/sh' '# Syntaxis browser toolchain fallback' \
      "if [ ! -x $binary ]; then" \
      "  /run/kw/bin/syntaxis-install $profile >&2 || exit \$?" \
      "fi" \
      "exec $binary \"\$@\"" >"$temp"
    chmod 755 "$temp"
  fi
  mv -f "$temp" "$path"
  temp=
done
`;
  const result = await vm.exec("sh", ["-c", setup, "sh", ...commands], {
    cwd: "/",
    user: "root",
    signal: AbortSignal.timeout(20_000),
  });
  if (result.exitCode !== 0) {
    throw new Error(`Could not register browser toolchain fallbacks. ${result.stderr.trim()}`);
  }
}

// Slow connections can take minutes for an archive; a download that stops
// receiving data fails after this long instead.
export const downloadLimits = { stallMs: 60_000 };

export async function downloadToolchain(base, archive, label, signal) {
  const stalled = new AbortController();
  let timer;
  const wait = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stalled.abort(), downloadLimits.stallMs);
  };
  const tooLarge = () => new Error("Toolchain archive is too large.");
  wait();
  try {
    const response = await fetch(`${base}/toolchains/${archive}`, {
      mode: "same-origin",
      signal: AbortSignal.any([signal, stalled.signal]),
    });
    if (!response.ok)
      throw new Error(`Could not download the ${label} toolchain (HTTP ${response.status}).`);
    const declared = Number(response.headers.get("content-length"));
    if (declared > MAX_TOOLCHAIN_BYTES) throw tooLarge();
    // Fill one buffer of the declared size, so the archive is held only once.
    let bytes = new Uint8Array(declared > 0 ? declared : 1024 * 1024);
    let size = 0;
    const reader = response.body.getReader();
    for (;;) {
      wait();
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > MAX_TOOLCHAIN_BYTES) {
        await reader.cancel();
        throw tooLarge();
      }
      if (size + value.length > bytes.length) {
        const grown = new Uint8Array(Math.max(bytes.length * 2, size + value.length));
        grown.set(bytes.subarray(0, size));
        bytes = grown;
      }
      bytes.set(value, size);
      size += value.length;
    }
    return size === bytes.length ? bytes : bytes.slice(0, size);
  } catch (error) {
    if (stalled.signal.aborted && !signal.aborted)
      throw new Error(`The ${label} download stopped. Check the connection and try again.`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function unpackAlpinePackages(bytes) {
  let expanded = 0;
  return unzipSync(bytes, {
    filter({ name: path, originalSize }) {
      expanded += originalSize;
      if (!APK_ENTRY.test(path) || expanded > MAX_TOOLCHAIN_BYTES) {
        throw new Error("Invalid toolchain archive.");
      }
      return true;
    },
  });
}

async function installToolchain(vm, sdk, base, name, signal) {
  const { label, packages, repositories } = TOOLCHAINS[name];
  const offline = ["--no-network", "--repositories-file", "/dev/null"];
  const options = { cwd: "/", user: "root", signal, maxBuffer: 64 * 1024 };
  const installed = await vm.exec("apk", [...offline, "info", "--exists", ...packages], options);
  if (installed.exitCode === 0) return false;

  const files = unpackAlpinePackages(await downloadToolchain(base, `${name}.zip`, label, signal));
  const filesystem = new sdk.MemoryFs();
  for (const [path, data] of Object.entries(files)) filesystem.writeFile(`/${path}`, data);
  const path = "/mnt/syntaxis-toolchain";
  const mount = await vm.mount(path, filesystem, { readOnly: true });
  try {
    const args = [
      ...offline,
      ...repositories.flatMap((repository) => ["--repository", `${path}/${repository}`]),
      "--no-progress",
      "add",
      ...packages,
    ];
    const result = await vm.exec("apk", args, options);
    if (result.exitCode !== 0) {
      throw new Error(
        `Could not install ${label}. ${result.stderr.trim() || result.stdout.trim()}`,
      );
    }
    await vm.sync();
    return true;
  } finally {
    if (mount.mounted) await mount.unmount();
  }
}

async function installPi(vm, sdk, base, signal) {
  const options = { cwd: "/", signal, maxBuffer: 64 * 1024 };
  const installed = await vm.exec("test", ["-x", `${piPrefix}/bin/pi`], options);
  if (installed.exitCode === 0) return false;
  // One archive at a time keeps memory use down on phones.
  await installToolchain(vm, sdk, base, "node", signal);
  await registerToolchainFallbacks(vm, "node");
  const archive = await downloadToolchain(base, "pi.tar.gz", "Pi", signal);
  const fs = new sdk.MemoryFs();
  fs.writeFile("/pi.tar.gz", archive);
  const mount = await vm.mount("/mnt/syntaxis-pi", fs, { readOnly: true });
  try {
    const setup = String.raw`
set -eu
mkdir -p "$(dirname "$1")"
stage=$1.installing
rm -rf "$stage"
mkdir -m 755 "$stage"
trap 'rm -rf "$stage"' EXIT
tar -xzf /mnt/syntaxis-pi/pi.tar.gz -C "$stage"
test -x "$stage/bin/pi"
mv -T "$stage" "$1"
`;
    const result = await vm.exec("sh", ["-c", setup, "sh", piPrefix], options);
    if (result.exitCode !== 0) {
      throw new Error(`Could not install Pi. ${result.stderr.trim() || result.stdout.trim()}`);
    }
    await vm.sync();
    return true;
  } finally {
    if (mount.mounted) await mount.unmount();
  }
}

// Each workspace already owns a persistent Linux disk. Keep package-manager
// links, modes and native modules there while exposing them at Node's usual path.
export function workspaceDependencies(vm, root) {
  let mounted = false;
  let pending;
  return async (checkMount = false) => {
    if (mounted && !checkMount) return true;
    pending ??= (async () => {
      try {
        await root.getFileHandle("package.json");
      } catch (error) {
        if (error.name === "NotFoundError" || error.name === "TypeMismatchError") return false;
        throw error;
      }
      const result = await vm.exec(
        "sh",
        [
          "-c",
          String.raw`
set -eu
if ! mountpoint -q /workspace/node_modules; then
  mkdir -p /workspace/node_modules "$HOME/.local/share/syntaxis/node_modules"
  sudo -n mount --bind "$HOME/.local/share/syntaxis/node_modules" /workspace/node_modules
fi
`,
        ],
        { cwd: "/workspace", signal: AbortSignal.timeout(20_000) },
      );
      if (result.exitCode !== 0) {
        throw new Error(result.stderr.trim() || "Could not mount Linux node_modules.");
      }
      mounted = true;
      return true;
    })().finally(() => {
      pending = undefined;
    });
    return pending;
  };
}

export async function prepareToolchains(vm, sdk, base) {
  await installToolchain(vm, sdk, base, "git", AbortSignal.timeout(10 * 60_000));

  await vm.addCommand("syntaxis-help", () => terminalHelp);
  const profile = await vm.exec(
    "sh",
    [
      "-c",
      String.raw`cat > /etc/profile.d/syntaxis-help.sh <<'PROFILE'
case $- in
  *i*) alias help=syntaxis-help ;;
esac
PROFILE`,
    ],
    { cwd: "/", user: "root", signal: AbortSignal.timeout(20_000) },
  );
  if (profile.exitCode !== 0) {
    throw new Error(`Could not set up browser terminal tools. ${profile.stderr.trim()}`);
  }

  let installing = Promise.resolve();
  await vm.addCommand("syntaxis-install", async ({ args, stdout, signal }) => {
    const [name] = args;
    if (args.length === 0 || name === "--help") {
      return "Usage: syntaxis-install node|python|pi\nGit is included.\n";
    }
    if (args.length !== 1 || !Object.hasOwn(commandFallbacks, name)) {
      throw new Error("Choose a toolchain with syntaxis-install node, python or pi.");
    }

    const label = name === "pi" ? "Pi" : TOOLCHAINS[name].label;
    const writer = stdout.getWriter();
    try {
      await writer.write(`Checking ${label}…\n`);
      const operation = installing.then(async () => {
        signal.throwIfAborted();
        const deadline = AbortSignal.any([
          signal,
          AbortSignal.timeout(name === "pi" ? 20 * 60_000 : 10 * 60_000),
        ]);
        const changed =
          name === "pi"
            ? await installPi(vm, sdk, base, deadline)
            : await installToolchain(vm, sdk, base, name, deadline);
        await registerToolchainFallbacks(vm, name);
        return changed;
      });
      installing = operation.catch(() => {});
      const changed = await operation;
      return changed ? `Installed ${label}.\n` : `The ${label} toolchain is already installed.\n`;
    } finally {
      writer.releaseLock();
    }
  });
  await registerToolchainFallbacks(vm);
}
