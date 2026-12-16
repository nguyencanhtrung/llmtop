#!/usr/bin/env bash
set -euo pipefail

# llmtop interactive installer
# Checks platform, Node.js (22.18+ or 24+ with SQLite FTS5) & npm,
# optional multi-server sync tools (ssh/rsync), installs llmtop@latest,
# and verifies the CLI + PATH setup.

LLMTOP_NODE_DIR="${LLMTOP_NODE_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/llmtop/node}"
LLMTOP_NPM_PREFIX="${LLMTOP_NPM_PREFIX:-$HOME/.local}"
LLMTOP_PACKAGE_SPEC="${LLMTOP_PACKAGE_SPEC:-llmtop@latest}"
LLMTOP_NODE_DIST_URL="${LLMTOP_NODE_DIST_URL:-https://nodejs.org/dist}"
LLMTOP_NODE_MAJOR="${LLMTOP_NODE_MAJOR:-24}"

ORIGINAL_PATH="${PATH:-}"
AUTO_YES=0
WITH_SYNC=""
DRY_RUN=0
TMP_DIR=""
NEW_BIN_DIRS=()

cleanup() {
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

# Colors (only when stdout is a TTY and NO_COLOR is unset)
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  C_RESET=$'\033[0m'
  C_BOLD=$'\033[1m'
  C_DIM=$'\033[2m'
  C_GREEN=$'\033[32m'
  C_YELLOW=$'\033[33m'
  C_RED=$'\033[31m'
  C_CYAN=$'\033[36m'
else
  C_RESET=""
  C_BOLD=""
  C_DIM=""
  C_GREEN=""
  C_YELLOW=""
  C_RED=""
  C_CYAN=""
fi

ok()   { printf "  %s[OK]%s  %s\n" "$C_GREEN" "$C_RESET" "$*"; }
info() { printf "  %s[..]%s  %s\n" "$C_CYAN" "$C_RESET" "$*"; }
warn() { printf "  %s[!]%s   %s\n" "$C_YELLOW" "$C_RESET" "$*"; }
err()  { printf "  %s[ERR]%s %s\n" "$C_RED" "$C_RESET" "$*" >&2; }
step() { printf "\n%s[%s]%s %s%s%s\n" "$C_BOLD" "$1" "$C_RESET" "$C_BOLD" "$2" "$C_RESET"; }

usage() {
  cat <<'EOF'
Usage: install.sh [options]

Interactive installer for llmtop. Checks dependencies, asks before installing
missing tools, and installs the latest llmtop package via npm.

Options:
  -y, --yes        Auto-confirm required steps (user-local Node.js, ~/.local npm
                   prefix fallback, PATH update). Skips optional ssh/rsync
                   unless --with-sync is also passed.
  --with-sync      Auto-confirm installing missing optional ssh/rsync tools.
  --no-sync        Skip installing missing optional ssh/rsync without prompting.
  --dry-run        Check environment and print planned actions without changing files.
  -h, --help       Show this help message and exit.

Environment overrides:
  LLMTOP_NODE_DIR       User-local Node.js directory (default: ~/.local/share/llmtop/node)
  LLMTOP_NPM_PREFIX     Fallback npm global prefix (default: ~/.local)
  LLMTOP_PACKAGE_SPEC   npm package spec to install (default: llmtop@latest)
  LLMTOP_NODE_DIST_URL  Node.js dist mirror URL (default: https://nodejs.org/dist)
  LLMTOP_NODE_MAJOR     Node.js major version to install (default: 24)
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    -y|--yes)
      AUTO_YES=1
      shift
      ;;
    --with-sync)
      WITH_SYNC="yes"
      shift
      ;;
    --no-sync)
      WITH_SYNC="no"
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      err "Unknown option: $1"
      printf "\nRun with --help for usage.\n" >&2
      exit 1
      ;;
  esac
done

ask_yes_no() {
  local prompt="$1"
  local default_ans="${2:-N}"
  local hint="[y/N]"
  if [ "$default_ans" = "Y" ] || [ "$default_ans" = "y" ]; then
    hint="[Y/n]"
  fi

  local reply=""
  if [ -t 0 ]; then
    printf "  %s %s: " "$prompt" "$hint"
    IFS= read -r reply || true
  elif [ -z "${LLMTOP_STDIN_PROMPTS:-}" ] && (: </dev/tty) 2>/dev/null; then
    printf "  %s %s: " "$prompt" "$hint" >/dev/tty
    IFS= read -r reply </dev/tty || true
  else
    printf "  %s %s: " "$prompt" "$hint"
    IFS= read -r reply || true
  fi

  reply="$(printf "%s" "$reply" | tr '[:upper:]' '[:lower:]' | xargs 2>/dev/null || true)"
  if [ -z "$reply" ]; then
    reply="$(printf "%s" "$default_ans" | tr '[:upper:]' '[:lower:]')"
  fi

  case "$reply" in
    y|yes) return 0 ;;
    *) return 1 ;;
  esac
}

path_contains() {
  local haystack=":$1:"
  local needle=":$2:"
  case "$haystack" in
    *"$needle"*) return 0 ;;
    *) return 1 ;;
  esac
}

record_new_bin_dir() {
  local dir="$1"
  if ! path_contains "$ORIGINAL_PATH" "$dir"; then
    local existing
    for existing in "${NEW_BIN_DIRS[@]+"${NEW_BIN_DIRS[@]}"}"; do
      if [ "$existing" = "$dir" ]; then
        return 0
      fi
    done
    NEW_BIN_DIRS+=("$dir")
  fi
}

prepend_path_once() {
  local dir="$1"
  if ! path_contains "$PATH" "$dir"; then
    export PATH="$dir:$PATH"
  fi
}

check_node_bin() {
  local node_bin="$1"
  NODE_CHECK_REASON=""

  if [ -z "$node_bin" ] || [ ! -x "$node_bin" ]; then
    NODE_CHECK_REASON="node binary not found"
    return 1
  fi

  local raw_ver
  raw_ver="$("$node_bin" -v 2>/dev/null || true)"
  if [ -z "$raw_ver" ]; then
    NODE_CHECK_REASON="failed to run '$node_bin -v'"
    return 1
  fi

  local ver="${raw_ver#v}"
  local major minor
  major="${ver%%.*}"
  local rest="${ver#*.}"
  minor="${rest%%.*}"

  if ! printf "%s" "$major" | grep -qE '^[0-9]+$' || ! printf "%s" "$minor" | grep -qE '^[0-9]+$'; then
    NODE_CHECK_REASON="could not parse Node.js version '$raw_ver'"
    return 1
  fi

  if [ "$major" -eq 23 ]; then
    NODE_CHECK_REASON="Node $raw_ver is unsupported (Node 23 lacks the SQLite FTS5 module; requires 22.18+ or 24+)"
    return 1
  fi

  if [ "$major" -lt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -lt 18 ]; }; then
    NODE_CHECK_REASON="Node $raw_ver is too old (requires Node 22.18+ or 24+)"
    return 1
  fi

  if ! "$node_bin" -e 'const { DatabaseSync } = require("node:sqlite"); new DatabaseSync(":memory:").exec("CREATE VIRTUAL TABLE t USING fts5(x)");' >/dev/null 2>&1; then
    NODE_CHECK_REASON="Node $raw_ver does not support node:sqlite with FTS5"
    return 1
  fi

  NODE_DETECTED_VERSION="$raw_ver"
  return 0
}

fetch_to_file() {
  local url="$1"
  local dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$url" -o "$dest"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "$url"
  else
    err "Neither curl nor wget is installed; cannot download files."
    return 1
  fi
}

verify_sha256() {
  local file="$1"
  local expected="$2"
  local actual=""
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$file" | awk '{print $1}')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$file" | awk '{print $1}')"
  else
    warn "Neither sha256sum nor shasum found; skipping checksum verification."
    return 0
  fi

  if [ "$actual" != "$expected" ]; then
    err "SHA-256 mismatch for $file"
    err "  Expected: $expected"
    err "  Actual:   $actual"
    return 1
  fi
  return 0
}

is_dir_writable() {
  local dir="$1"
  if [ -d "$dir" ]; then
    [ -w "$dir" ]
    return $?
  fi
  local parent
  parent="$(dirname "$dir")"
  while [ "$parent" != "/" ] && [ ! -d "$parent" ]; do
    parent="$(dirname "$parent")"
  done
  [ -w "$parent" ]
}

is_npm_prefix_writable() {
  local prefix="$1"
  if [ -z "$prefix" ]; then
    return 1
  fi
  if [ -d "$prefix/lib/node_modules" ] && [ ! -w "$prefix/lib/node_modules" ]; then
    return 1
  fi
  if [ -d "$prefix/bin" ] && [ ! -w "$prefix/bin" ]; then
    return 1
  fi
  is_dir_writable "$prefix"
}

detect_shell_profile() {
  local shell_name
  shell_name="$(basename "${SHELL:-}")"
  case "$shell_name" in
    zsh)  printf "%s\n" "$HOME/.zshrc" ;;
    bash) printf "%s\n" "$HOME/.bashrc" ;;
    *)    printf "%s\n" "$HOME/.profile" ;;
  esac
}

# ---------------------------------------------------------------------------
# Banner
# ---------------------------------------------------------------------------
printf "%sllmtop installer%s" "$C_BOLD" "$C_RESET"
if [ "$DRY_RUN" -eq 1 ]; then
  printf " %s(dry-run)%s" "$C_YELLOW" "$C_RESET"
fi
printf "\n"
printf "%s------------------------------------------------------------%s\n" "$C_DIM" "$C_RESET"
printf "  Flow:\n"
printf "    1. Check platform (Linux / macOS)\n"
printf "    2. Check Node.js (22.18+ or 24+ with SQLite FTS5) & npm\n"
printf "    3. Check optional multi-server sync tools (ssh, rsync)\n"
printf "    4. Install %s via npm\n" "$LLMTOP_PACKAGE_SPEC"
printf "    5. Verify llmtop CLI & PATH\n"
printf "%s------------------------------------------------------------%s\n" "$C_DIM" "$C_RESET"

# ---------------------------------------------------------------------------
# [1/5] Platform check
# ---------------------------------------------------------------------------
step "1/5" "Checking platform"

UNAME_S="${LLMTOP_UNAME_S:-$(uname -s)}"
UNAME_M="${LLMTOP_UNAME_M:-$(uname -m)}"

case "$UNAME_S" in
  Linux)  OS="linux" ;;
  Darwin) OS="darwin" ;;
  MINGW*|MSYS*|CYGWIN*|Windows_NT)
    err "Windows is not supported by llmtop."
    exit 1
    ;;
  *)
    err "Unsupported operating system: $UNAME_S (llmtop supports Linux and macOS)."
    exit 1
    ;;
esac

case "$UNAME_M" in
  x86_64|amd64)  ARCH="x64" ;;
  arm64|aarch64) ARCH="arm64" ;;
  *)
    err "Unsupported CPU architecture: $UNAME_M (supported: x86_64/amd64, arm64/aarch64)."
    exit 1
    ;;
esac

ok "Platform: $OS ($ARCH)"

# ---------------------------------------------------------------------------
# [2/5] Node.js & npm check
# ---------------------------------------------------------------------------
step "2/5" "Checking Node.js (22.18+ or 24+ with SQLite FTS5) & npm"

NODE_OK=0
NODE_DETECTED_VERSION=""
NODE_CHECK_REASON=""
ACTIVE_NODE_BIN="$(command -v node 2>/dev/null || true)"

if [ -n "$ACTIVE_NODE_BIN" ]; then
  if check_node_bin "$ACTIVE_NODE_BIN"; then
    if command -v npm >/dev/null 2>&1; then
      NODE_OK=1
    else
      NODE_CHECK_REASON="node $NODE_DETECTED_VERSION found at $ACTIVE_NODE_BIN, but npm is missing"
    fi
  fi
else
  NODE_CHECK_REASON="node is not installed or not on PATH"
fi

# Fallback: check previous user-local install
if [ "$NODE_OK" -eq 0 ] && [ -x "$LLMTOP_NODE_DIR/bin/node" ]; then
  if check_node_bin "$LLMTOP_NODE_DIR/bin/node" && [ -x "$LLMTOP_NODE_DIR/bin/npm" ]; then
    prepend_path_once "$LLMTOP_NODE_DIR/bin"
    record_new_bin_dir "$LLMTOP_NODE_DIR/bin"
    ACTIVE_NODE_BIN="$LLMTOP_NODE_DIR/bin/node"
    NODE_OK=1
  fi
fi

if [ "$NODE_OK" -eq 1 ]; then
  ok "Node $NODE_DETECTED_VERSION (SQLite FTS5 OK) at $ACTIVE_NODE_BIN"
  ok "npm $(npm -v 2>/dev/null || echo 'found') at $(command -v npm)"
else
  warn "$NODE_CHECK_REASON"
  printf "\n"
  info "llmtop requires Node.js 22.18+ or 24+ (with SQLite FTS5) and npm."
  info "Can install official Node.js v${LLMTOP_NODE_MAJOR} LTS (user-local, NO sudo required):"
  info "  Target directory: $LLMTOP_NODE_DIR"
  info "  Source:           $LLMTOP_NODE_DIST_URL/latest-v${LLMTOP_NODE_MAJOR}.x/"
  info "  System Node (if any) will NOT be modified."
  printf "\n"

  SHOULD_INSTALL_NODE=0
  if [ "$AUTO_YES" -eq 1 ]; then
    SHOULD_INSTALL_NODE=1
    info "Auto-confirmed (--yes): installing user-local Node.js v${LLMTOP_NODE_MAJOR} LTS."
  elif ask_yes_no "Install user-local Node.js v${LLMTOP_NODE_MAJOR} LTS into $LLMTOP_NODE_DIR?" "N"; then
    SHOULD_INSTALL_NODE=1
  fi

  if [ "$SHOULD_INSTALL_NODE" -eq 0 ]; then
    err "Cannot continue without a compatible Node.js & npm."
    info "Install Node.js 22.18+ or 24+ manually from https://nodejs.org/ and re-run."
    exit 1
  fi

  if [ "$DRY_RUN" -eq 1 ]; then
    info "[dry-run] Would download Node.js v${LLMTOP_NODE_MAJOR}.x (${OS}-${ARCH}) to $LLMTOP_NODE_DIR"
    info "[dry-run] Would verify SHA-256 and prepend $LLMTOP_NODE_DIR/bin to PATH"
    record_new_bin_dir "$LLMTOP_NODE_DIR/bin"
  else
    if ! command -v tar >/dev/null 2>&1; then
      err "'tar' is required to extract Node.js. Please install tar and re-run."
      exit 1
    fi

    TMP_DIR="$(mktemp -d)"
    SHASUMS_FILE="$TMP_DIR/SHASUMS256.txt"
    SHASUMS_URL="$LLMTOP_NODE_DIST_URL/latest-v${LLMTOP_NODE_MAJOR}.x/SHASUMS256.txt"

    info "Fetching release index from $SHASUMS_URL..."
    fetch_to_file "$SHASUMS_URL" "$SHASUMS_FILE"

    TARBALL_LINE="$(grep -E "node-v[0-9]+\.[0-9]+\.[0-9]+-${OS}-${ARCH}\.tar\.gz$" "$SHASUMS_FILE" | head -n 1 || true)"
    if [ -z "$TARBALL_LINE" ]; then
      err "Could not find a Node.js v${LLMTOP_NODE_MAJOR}.x ${OS}-${ARCH} .tar.gz release in SHASUMS256.txt."
      exit 1
    fi

    EXPECTED_SHA="$(printf "%s" "$TARBALL_LINE" | awk '{print $1}')"
    TARBALL_NAME="$(printf "%s" "$TARBALL_LINE" | awk '{print $2}')"
    TARBALL_URL="$LLMTOP_NODE_DIST_URL/latest-v${LLMTOP_NODE_MAJOR}.x/$TARBALL_NAME"
    TARBALL_PATH="$TMP_DIR/$TARBALL_NAME"

    info "Downloading $TARBALL_NAME..."
    fetch_to_file "$TARBALL_URL" "$TARBALL_PATH"

    info "Verifying SHA-256 checksum..."
    verify_sha256 "$TARBALL_PATH" "$EXPECTED_SHA"
    ok "Checksum verified"

    info "Extracting into $LLMTOP_NODE_DIR..."
    rm -rf "$LLMTOP_NODE_DIR"
    mkdir -p "$LLMTOP_NODE_DIR"
    tar -xzf "$TARBALL_PATH" -C "$LLMTOP_NODE_DIR" --strip-components=1

    prepend_path_once "$LLMTOP_NODE_DIR/bin"
    record_new_bin_dir "$LLMTOP_NODE_DIR/bin"

    if ! check_node_bin "$LLMTOP_NODE_DIR/bin/node" || ! command -v npm >/dev/null 2>&1; then
      err "Installed Node.js at $LLMTOP_NODE_DIR failed verification: ${NODE_CHECK_REASON:-npm missing}"
      exit 1
    fi

    ok "Node $NODE_DETECTED_VERSION (SQLite FTS5 OK) installed at $LLMTOP_NODE_DIR/bin/node"
    ok "npm $(npm -v 2>/dev/null || echo 'found') ready"
  fi
fi

# ---------------------------------------------------------------------------
# [3/5] Optional multi-server sync tools (ssh, rsync)
# ---------------------------------------------------------------------------
step "3/5" "Checking optional multi-server sync tools (ssh, rsync)"

MISSING_SYNC=()
command -v ssh >/dev/null 2>&1 || MISSING_SYNC+=("ssh")
command -v rsync >/dev/null 2>&1 || MISSING_SYNC+=("rsync")

if [ "${#MISSING_SYNC[@]}" -eq 0 ]; then
  ok "ssh and rsync are available"
else
  warn "Missing optional tools: ${MISSING_SYNC[*]}"
  info "Why: ssh and rsync are ONLY needed for multi-server sync (llmtop machine add)."
  info "     Local usage tracking and the dashboard work normally without them."

  if [ "$WITH_SYNC" = "no" ]; then
    info "Skipped (--no-sync)."
  else
    SYNC_CMD=()
    NEEDS_SUDO=0

    if [ "$OS" = "darwin" ]; then
      if command -v brew >/dev/null 2>&1; then
        PKGS=()
        for tool in "${MISSING_SYNC[@]}"; do
          [ "$tool" = "ssh" ] && PKGS+=("openssh")
          [ "$tool" = "rsync" ] && PKGS+=("rsync")
        done
        SYNC_CMD=(brew install "${PKGS[@]}")
      fi
    else
      SUDO_PREFIX=()
      if [ "$(id -u)" -ne 0 ]; then
        NEEDS_SUDO=1
        SUDO_PREFIX=(sudo)
      fi

      if command -v apt-get >/dev/null 2>&1; then
        PKGS=()
        for tool in "${MISSING_SYNC[@]}"; do
          [ "$tool" = "ssh" ] && PKGS+=("openssh-client")
          [ "$tool" = "rsync" ] && PKGS+=("rsync")
        done
        SYNC_CMD=("${SUDO_PREFIX[@]}" sh -c "apt-get update && apt-get install -y ${PKGS[*]}")
      elif command -v dnf >/dev/null 2>&1; then
        PKGS=()
        for tool in "${MISSING_SYNC[@]}"; do
          [ "$tool" = "ssh" ] && PKGS+=("openssh-clients")
          [ "$tool" = "rsync" ] && PKGS+=("rsync")
        done
        SYNC_CMD=("${SUDO_PREFIX[@]}" dnf install -y "${PKGS[@]}")
      elif command -v yum >/dev/null 2>&1; then
        PKGS=()
        for tool in "${MISSING_SYNC[@]}"; do
          [ "$tool" = "ssh" ] && PKGS+=("openssh-clients")
          [ "$tool" = "rsync" ] && PKGS+=("rsync")
        done
        SYNC_CMD=("${SUDO_PREFIX[@]}" yum install -y "${PKGS[@]}")
      elif command -v pacman >/dev/null 2>&1; then
        PKGS=()
        for tool in "${MISSING_SYNC[@]}"; do
          [ "$tool" = "ssh" ] && PKGS+=("openssh")
          [ "$tool" = "rsync" ] && PKGS+=("rsync")
        done
        SYNC_CMD=("${SUDO_PREFIX[@]}" pacman -S --noconfirm "${PKGS[@]}")
      elif command -v apk >/dev/null 2>&1; then
        PKGS=()
        for tool in "${MISSING_SYNC[@]}"; do
          [ "$tool" = "ssh" ] && PKGS+=("openssh-client")
          [ "$tool" = "rsync" ] && PKGS+=("rsync")
        done
        SYNC_CMD=("${SUDO_PREFIX[@]}" apk add "${PKGS[@]}")
      elif command -v zypper >/dev/null 2>&1; then
        PKGS=()
        for tool in "${MISSING_SYNC[@]}"; do
          [ "$tool" = "ssh" ] && PKGS+=("openssh")
          [ "$tool" = "rsync" ] && PKGS+=("rsync")
        done
        SYNC_CMD=("${SUDO_PREFIX[@]}" zypper install -y "${PKGS[@]}")
      fi
    fi

    if [ "${#SYNC_CMD[@]}" -eq 0 ]; then
      warn "Could not detect a supported package manager to install ${MISSING_SYNC[*]} automatically."
      info "Skipping optional sync tools; install them manually later if you use 'llmtop machine add'."
    else
      printf "\n"
      info "Command to install missing sync tools:"
      info "  ${SYNC_CMD[*]}"
      if [ "$NEEDS_SUDO" -eq 1 ]; then
        warn "Note: this step requires sudo privileges."
      fi

      INSTALL_SYNC=0
      if [ "$WITH_SYNC" = "yes" ]; then
        INSTALL_SYNC=1
      elif [ "$AUTO_YES" -eq 1 ]; then
        info "Skipping optional ssh/rsync (--yes skips optional tools; pass --with-sync to install them)."
      elif ask_yes_no "Install optional ${MISSING_SYNC[*]} now?" "N"; then
        INSTALL_SYNC=1
      fi

      if [ "$INSTALL_SYNC" -eq 1 ]; then
        if [ "$DRY_RUN" -eq 1 ]; then
          info "[dry-run] Would run: ${SYNC_CMD[*]}"
        else
          if "${SYNC_CMD[@]}"; then
            ok "Installed ${MISSING_SYNC[*]}"
          else
            warn "Failed to install ${MISSING_SYNC[*]}; continuing with llmtop installation."
          fi
        fi
      else
        info "Skipped optional ${MISSING_SYNC[*]}. Continuing with llmtop installation."
      fi
    fi
  fi
fi

# ---------------------------------------------------------------------------
# [4/5] Install llmtop@latest via npm
# ---------------------------------------------------------------------------
step "4/5" "Installing $LLMTOP_PACKAGE_SPEC via npm"

if [ "$DRY_RUN" -eq 1 ] && ! command -v npm >/dev/null 2>&1; then
  info "[dry-run] Would run: npm install -g $LLMTOP_PACKAGE_SPEC (or --prefix $LLMTOP_NPM_PREFIX if not writable)"
else
  NPM_GLOBAL_PREFIX="$(npm prefix -g 2>/dev/null || true)"
  NPM_INSTALL_ARGS=(install -g "$LLMTOP_PACKAGE_SPEC")

  if is_npm_prefix_writable "$NPM_GLOBAL_PREFIX"; then
    info "Global npm prefix is writable: $NPM_GLOBAL_PREFIX"
  else
    warn "Global npm prefix ($NPM_GLOBAL_PREFIX) is not writable without sudo."
    info "Can install into user-local prefix instead (no sudo needed):"
    info "  npm install -g --prefix \"$LLMTOP_NPM_PREFIX\" \"$LLMTOP_PACKAGE_SPEC\""
    printf "\n"

    USE_LOCAL_PREFIX=0
    if [ "$AUTO_YES" -eq 1 ]; then
      USE_LOCAL_PREFIX=1
      info "Auto-confirmed (--yes): using prefix $LLMTOP_NPM_PREFIX."
    elif ask_yes_no "Install into $LLMTOP_NPM_PREFIX instead of using sudo?" "Y"; then
      USE_LOCAL_PREFIX=1
    fi

    if [ "$USE_LOCAL_PREFIX" -eq 0 ]; then
      err "Aborted. You can run manually: sudo npm install -g $LLMTOP_PACKAGE_SPEC"
      exit 1
    fi

    NPM_INSTALL_ARGS=(install -g --prefix "$LLMTOP_NPM_PREFIX" "$LLMTOP_PACKAGE_SPEC")
    prepend_path_once "$LLMTOP_NPM_PREFIX/bin"
    record_new_bin_dir "$LLMTOP_NPM_PREFIX/bin"
  fi

  if [ "$DRY_RUN" -eq 1 ]; then
    info "[dry-run] Would run: npm ${NPM_INSTALL_ARGS[*]}"
  else
    info "Running: npm ${NPM_INSTALL_ARGS[*]}"
    npm "${NPM_INSTALL_ARGS[@]}"
    ok "Installed $LLMTOP_PACKAGE_SPEC"
  fi
fi

# ---------------------------------------------------------------------------
# [5/5] Verify installation & PATH
# ---------------------------------------------------------------------------
step "5/5" "Verifying installation & PATH"

if [ "$DRY_RUN" -eq 1 ]; then
  ok "[dry-run] Dry run complete. No files were modified."
  exit 0
fi

LLMTOP_BIN="$(command -v llmtop 2>/dev/null || true)"
if [ -z "$LLMTOP_BIN" ]; then
  err "'llmtop' command not found on PATH after installation."
  err "Current PATH: $PATH"
  exit 1
fi

LLMTOP_VER="$("$LLMTOP_BIN" --version 2>/dev/null || true)"
ok "llmtop ${LLMTOP_VER:-installed} at $LLMTOP_BIN"

if [ "${#NEW_BIN_DIRS[@]}" -gt 0 ]; then
  PROFILE_FILE="$(detect_shell_profile)"
  EXPORT_DIRS="$(IFS=:; printf "%s" "${NEW_BIN_DIRS[*]}")"
  EXPORT_LINE="export PATH=\"$EXPORT_DIRS:\$PATH\""

  ALREADY_IN_PROFILE=0
  if [ -f "$PROFILE_FILE" ]; then
    ALL_PRESENT=1
    for d in "${NEW_BIN_DIRS[@]}"; do
      if ! grep -Fq "$d" "$PROFILE_FILE"; then
        ALL_PRESENT=0
        break
      fi
    done
    ALREADY_IN_PROFILE="$ALL_PRESENT"
  fi

  if [ "$ALREADY_IN_PROFILE" -eq 0 ]; then
    printf "\n"
    info "New bin directory(s) not in your original PATH: $EXPORT_DIRS"
    info "Shell profile: $PROFILE_FILE"

    UPDATE_PROFILE=0
    if [ "$AUTO_YES" -eq 1 ]; then
      UPDATE_PROFILE=1
      info "Auto-confirmed (--yes): adding PATH entry to $PROFILE_FILE."
    elif ask_yes_no "Add '$EXPORT_LINE' to $PROFILE_FILE?" "Y"; then
      UPDATE_PROFILE=1
    fi

    if [ "$UPDATE_PROFILE" -eq 1 ]; then
      mkdir -p "$(dirname "$PROFILE_FILE")"
      printf "\n# Added by llmtop installer\n%s\n" "$EXPORT_LINE" >> "$PROFILE_FILE"
      ok "Updated $PROFILE_FILE"
    else
      info "Skipped updating $PROFILE_FILE. Add this line manually:"
      printf "    %s\n" "$EXPORT_LINE"
    fi
  fi

  printf "\n"
  warn "Reload your shell to use 'llmtop' in this terminal:"
  printf "    source %s\n" "$PROFILE_FILE"
fi

printf "\n%sDone!%s Next steps:\n" "$C_GREEN" "$C_RESET"
printf "    llmtop start        # Start dashboard at http://localhost:4310\n"
printf "                        # In a terminal it offers once to point Claude Code's statusLine at llmtop (Quota tab)\n"
printf "    llmtop start --statusline yes   # or apply that change without a prompt\n"
printf "    llmtop --help       # Show CLI commands\n"
