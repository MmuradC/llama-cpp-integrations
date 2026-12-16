# Build from source

Most people only need a [release](https://github.com/MmuradC/llama-cpp-integrations/releases/latest).

## Quick steps

### Arch Linux

```bash
git clone https://github.com/MmuradC/llama-cpp-integrations.git
cd llama-cpp-integrations/packaging/aur
makepkg -si
```

```bash
systemctl --user enable --now llama-integrations-panel.service
llama-integrations-server -m model.gguf
```

Then open <http://127.0.0.1:8080>.

For a GPU build, run `LLAMA_CMAKE_FLAGS="-DGGML_CUDA=ON" makepkg -si`
(or `-DGGML_VULKAN=ON`).

### Linux and macOS

Needs Git, Python 3.10+ (with `venv`), CMake and a C/C++ compiler; on macOS the
Xcode command line tools (`xcode-select --install`).

```bash
git clone https://github.com/MmuradC/llama-cpp-integrations.git
git clone https://github.com/ggml-org/llama.cpp.git
git -C llama.cpp checkout v1.2.0
python3 llama-cpp-integrations/install.py llama.cpp --setup-backend
cmake -S llama.cpp -B llama.cpp/build
cmake --build llama.cpp/build --target llama-server -j
```

Run each in its own terminal:

```bash
llama.cpp/build/bin/llama-server -m model.gguf --port 8080
```

```bash
llama.cpp/panel/backend/.venv/bin/python llama.cpp/panel/backend/server.py
```

### Windows

Needs [Git](https://git-scm.com/download/win),
[Python 3.10+](https://www.python.org/downloads/windows/),
[CMake](https://cmake.org/download/) and Visual Studio Build Tools with the
"Desktop development with C++" workload. In PowerShell:

```powershell
git clone https://github.com/MmuradC/llama-cpp-integrations.git
git clone https://github.com/ggml-org/llama.cpp.git
git -C llama.cpp checkout v1.2.0
python llama-cpp-integrations\install.py llama.cpp --setup-backend
cmake -S llama.cpp -B llama.cpp\build
cmake --build llama.cpp\build --config Release --target llama-server -j
```

Run each in its own window:

```powershell
llama.cpp\build\bin\Release\llama-server.exe -m model.gguf --port 8080
```

```powershell
llama.cpp\panel\backend\.venv\Scripts\python.exe llama.cpp\panel\backend\server.py
```

## Details

The package is pinned to llama.cpp release `v1.2.0`
(commit `7b923e60af99239b876f33c192b736623ab573cf`). The installer matches every
file it replaces by SHA-256, so a checkout at another commit is refused instead of
half-modified.

## Requirements

| | |
|---|---|
| Python | 3.10 or newer (installer and backend) |
| llama.cpp | a clean checkout of the pinned release (`v1.2.0`) |
| Build | CMake, a C/C++ toolchain, Node.js 24+ (npm 11+) **only if you rebuild the UI** |
| Optional | NVIDIA driver for GPU stats; `rag_core.py` for RAG |

Linux x86_64, macOS arm64/x86_64 and Windows x64 are supported. The package is
tested on Linux; macOS and Windows are covered by the CI workflow
(`.github/workflows/panel-package.yml`, run on every push and pull request) and by keeping every script to the standard library
and path handling free of POSIX-only assumptions.

## Install

Unzip anywhere and point the installer at the checkout. Nothing is written
outside the checkout, so keep the package folder wherever you like.

```bash
unzip llama-cpp-integrations-0.2.0.zip
cd llama-cpp-integrations-0.2.0

# dry run first: prints every file it would change and writes nothing
python3 install.py /path/to/llama.cpp --check

# install, then create the backend venv and install its dependencies
python3 install.py /path/to/llama.cpp --setup-backend
```

On Windows, use `python` instead of `python3` and quote the path:

```bat
python install.py C:\src\llama.cpp --check
python install.py C:\src\llama.cpp --setup-backend
```

What the installer does:

1. Refuses if the checkout does not look like llama.cpp, or if a file it would
   replace does not match the pinned base.
2. Copies `panel/frontend` and `panel/backend` into the checkout.
3. Applies the overlay files, backing up every replaced file under
   `panel/.install-backup/<timestamp>/`.
4. Copies the prebuilt UI bundle to `ui/apps/chat/dist` (a previous `dist` is
   renamed to `ui/apps/chat/dist.integrations-backup-<timestamp>` first). Only the
   source package from a release has that bundle; a `git clone` does not, so pass
   `--build-ui` there (needs Node.js 24 or newer (npm 11+)).
5. With `--setup-backend`, creates `panel/backend/.venv` and pip-installs
   `panel/backend/requirements.txt`. This needs network access once.
6. Writes `panel/.install-state.json`, which `verify.py` and `uninstall.py`
   read.

Useful flags: `--force` (back up and replace conflicting files),
`--no-ui-dist` (do not touch `ui/apps/chat/dist`), `--build-ui` (run
`npm ci && npm run build` in `ui/apps/chat` instead of using the prebuilt bundle),
`--panel-port N` (writes the backend's port to `config.json`; see [Changing the port](configuration.md#changing-the-port)).

Every run is idempotent: re-running over a finished install reports every file
as unchanged.

## Build and run

```bash
cmake -S /path/to/llama.cpp -B /path/to/llama.cpp/build
cmake --build /path/to/llama.cpp/build --target llama-server -j

# terminal 1: the model server
/path/to/llama.cpp/build/bin/llama-server -m model.gguf --port 8080

# terminal 2: the panel backend
/path/to/llama.cpp/panel/backend/.venv/bin/python \
  /path/to/llama.cpp/panel/backend/server.py
```

Open <http://127.0.0.1:8080> and use the right-hand panel. The backend listens
on <http://127.0.0.1:9010>; the UI talks to it directly.

On Windows the venv interpreter is
`panel\backend\.venv\Scripts\python.exe`.

## Check the installation

```bash
python3 verify.py /path/to/llama.cpp
```

This re-hashes every installed file, checks the panel directories, the UI
bundle and (when present) imports the backend inside its venv. Exit code 0
means everything still matches the package.

## Upgrading from an earlier release

From 0.1.0 on, run the newer package's `install.py` on the same tree. Files the
earlier version wrote are replaced, the panel is updated in place (its venv
stays), and `uninstall.py` still restores the original llama.cpp files. A file
you edited by hand after installing is refused unless you pass `--force`.
Rebuild llama-server afterwards.

Builds before 0.1.0 were pinned to older llama.cpp commits (`59d5fad`, then
`d854d98`), where the chat UI lived in `tools/ui`. That layout is gone in
v1.2.0, so an older install cannot be upgraded in place: uninstall it with the
package it came from, check the tree out at `v1.2.0`, then install this one:

```bash
python3 old-package/uninstall.py /path/to/llama.cpp
git -C /path/to/llama.cpp fetch --tags
git -C /path/to/llama.cpp checkout v1.2.0
python3 install.py /path/to/llama.cpp
```

The panel's data lives in the browser and in the panel's state directory, not
in the tree, so it survives. Conversations compacted with the old `/compact`
keep their summary message but are sent whole again; run llama.cpp's own
`/compact` once to shorten them.

## Updating llama.cpp

The package replaces whole upstream files, so a `git pull` over an installed
tree conflicts. The tree is clean again after an uninstall:

```bash
python3 uninstall.py /path/to/llama.cpp     # restores the pinned base
git -C /path/to/llama.cpp pull              # or checkout the new commit
python3 install.py /path/to/llama.cpp --check   # needs a package pinned to that commit
```

A new upstream commit needs a package whose manifest is rebased onto it; the
installer refuses any file that does not match the pinned base.

## Uninstall

```bash
python3 uninstall.py /path/to/llama.cpp --check   # what would happen
python3 uninstall.py /path/to/llama.cpp
```

Replaced files are restored from `panel/.install-backup/`, added files are
deleted, and `panel/` plus `ui/apps/chat/dist` are restored or removed. If any
installed file changed after install, uninstall refuses and lists them;
`--force` proceeds but keeps your edited files and removes the rest. Rebuild
`llama-server` afterwards so the embedded UI asset is regenerated.
