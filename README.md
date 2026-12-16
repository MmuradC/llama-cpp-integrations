<p align="center">
  <img src="docs/images/logo.png" alt="llama-cpp-integrations logo" width="128">
</p>

<h1 align="center">llama-cpp-integrations</h1>

<p align="center">
  <b>An Expansion Pack for llama.cpp</b>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
  <a href="https://github.com/ggml-org/llama.cpp/releases/tag/v1.2.0"><img src="https://img.shields.io/badge/llama.cpp-v1.2.0-informational" alt="Pinned llama.cpp release"></a>
</p>

<p align="center">
  <a href="#features">Features</a> |
  <a href="#installation">Installation</a> |
  <a href="#documentation">Documentation</a> |
  <a href="#contributing">Contributing</a> |
  <a href="CHANGELOG.md">Changelog</a>
</p>

## Description

This project adds features to
[llama.cpp](https://github.com/ggml-org/llama.cpp), above all support for remote model APIs.

It is applied to a llama.cpp release checkout (v1.2.0) and compiled by the normal CMake
build, so the web UI still ships through `llama-server`, with one small Python
backend next to it.

## Features

- **Providers.** Use remote models through their APIs next to your local ones, and pin the ones you want.
- **Group settings.** llama.cpp's Groups, with instructions, memories, working directory, model and permission mode (Always ask or Auto) that new chats in a group inherit, plus incognito chats.
- **Side Sections.** Reasoning, running work and media beside the chat.
- **Device Sync.** Conversations and groups shared between your devices, and tools on remote machines.
- **Notifications.** Know when a reply is ready or waits for you.
- **Skills and Memory.** Add, edit and delete skills; the model keeps notes between chats.
- **Split.** Two chats side by side.

Also included: a task plan card, `ask_user` questions and file undo. Conversation
compaction (`/compact`), the context gauge, background shell tasks and the tool
permission modes (Always ask, Auto, Bypass) are llama.cpp's own, so the package
uses those instead of shipping its own.

## Showcase

Every page opens as a panel over the chat, so you never lose your place.

**Providers** keeps each remote API's key, usage and model list in one place (see [Using remote models](#using-remote-models-api-keys)).

![Providers page](docs/images/providers.png)

**Side sections** put the chat's files (Media), the model's Reasoning and its running tool calls (Background tasks) in cards beside the chat, so the answer stays readable.

![Chat with Media, Reasoning and Background tasks cards beside it](docs/images/side-sections.png)

**Group settings** extend llama.cpp's Groups: open a group's menu, choose Settings, and set its instructions, memories, working directory, model and permission mode. A new chat started in the group inherits them. Incognito chats keep nothing.

**Memory** lets the model keep notes between chats. It saves a note with `memory_save`, and every later chat starts with the list of notes, so it answers from them.

![The model answering from a saved note](docs/images/memory.png)

Integrations lists the notes like the skills, so you can read, add, edit and forget them.

![Memory notes in Integrations](docs/images/memory-notes.png)

**Split** shows two chats side by side. Type `/split` to open the second one; it opens by the golden ratio (61.8% / 38.2%), like Hyprland's dwindle layout.

![Two chats side by side](docs/images/split.png)

**RAG** keeps your documents in collections and lets the model search them with `rag_query`, using a local embedding model.

![RAG collections](docs/images/rag.png)

**Skills** are short, editable task procedures; only their name and one line reach the model until a task needs the rest.

![Skills in Integrations](docs/images/skills.png)

## Installation

There are two ways to install it:

| | Ready-made download | Build from source |
|---|---|---|
| Best for | trying it out | a GPU, or any other system |
| Runs on | CPU (Metal on macOS) | whatever you build for |
| Needs | Python 3.10 or newer | Git, Python 3.10+, CMake, a C/C++ compiler, Node.js 24+ with npm 11+ (builds the web UI) |

Either way, the web UI opens at <http://127.0.0.1:8080>. To use another port,
set `LLAMA_UI_PORT` for both programs.

### Option 1: Download

Get the archive for your system from the
[latest release](https://github.com/MmuradC/llama-cpp-integrations/releases/latest)
and unpack it.

| System | File |
|---|---|
| Windows (x64) | `llama-cpp-integrations-...-windows-x86_64.zip` |
| macOS (Apple silicon) | `llama-cpp-integrations-...-macos-arm64.tar.gz` |
| Linux (x86_64, glibc 2.35 or newer) | `llama-cpp-integrations-...-linux-x86_64.tar.gz` |

Then start the model server and the panel, each in its own terminal, from the
unpacked folder:

<table>
<tr><th>Linux and macOS</th><th>Windows</th></tr>
<tr><td>

```bash
./start-server.sh -m model.gguf
```

```bash
./start-panel.sh
```

</td><td>

```bat
start-server.cmd -m model.gguf
```

```bat
start-panel.cmd
```

</td></tr>
</table>

Good to know:

- **macOS:** the build is not signed, so run `xattr -dr com.apple.quarantine .` in the folder first.
- **Windows:** you also need the Microsoft Visual C++ Redistributable.
- **First start:** the panel creates its own Python environment and downloads its dependencies, so it needs internet once.

### Option 2: Build from source

**1. Install the tools.**

<details>
<summary>Debian, Ubuntu, Mint</summary>

```bash
sudo apt install git python3 python3-venv cmake build-essential libssl-dev
```

</details>

<details>
<summary>Fedora</summary>

```bash
sudo dnf install git python3 cmake gcc-c++ make openssl-devel
```

</details>

<details>
<summary>openSUSE</summary>

```bash
sudo zypper install git python3 cmake gcc-c++ make libopenssl-devel
```

</details>

<details>
<summary>Arch</summary>

```bash
sudo pacman -S --needed git python cmake base-devel openssl
```

</details>

<details>
<summary>macOS and Windows</summary>

See [Build from source](docs/install.md) for the tools and the PowerShell commands.

</details>

**2. Get the code and install the panel.** The package is pinned to one
llama.cpp release, so check that exact tag out.

```bash
git clone https://github.com/MmuradC/llama-cpp-integrations.git
git clone https://github.com/ggml-org/llama.cpp.git
git -C llama.cpp checkout v1.2.0
python3 llama-cpp-integrations/install.py llama.cpp --setup-backend --build-ui
```

`--build-ui` builds the web UI with npm, so it needs Node.js 24 or newer (npm 11+; npm 10 rejects the UI lock file). The built UI is not
kept in the repository; to build without Node.js, take the source package from the
[latest release](https://github.com/MmuradC/llama-cpp-integrations/releases/latest) (it contains
the built UI) instead of the `git clone`, and leave `--build-ui` out.

Qwen4 models load out of the box: v1.1.1 already supports them.

**3. Build.** Add `-DGGML_CUDA=ON` for an NVIDIA GPU (or `-DGGML_VULKAN=ON`).

```bash
cmake -S llama.cpp -B llama.cpp/build
cmake --build llama.cpp/build --target llama-server -j
```

**4. Run.** Use two terminals.

```bash
llama.cpp/build/bin/llama-server -m model.gguf --port 8080
```

```bash
llama.cpp/panel/backend/.venv/bin/python llama.cpp/panel/backend/server.py
```

**Open it from another computer (optional).** The panel only answers the machine
it runs on. To browse it from a laptop, give the server's address (a LAN or
Tailscale IP) when you install, and start `llama-server` with `--host 0.0.0.0`:

```bash
python3 llama-cpp-integrations/install.py llama.cpp --listen 100.64.0.5
```

Then open `http://100.64.0.5:8080`. Use the address you browse to; with
`--listen 0.0.0.0` the panel is open on every network, so also pass
`--origin http://<address>:8080`. With a specific address the panel also keeps
listening on `127.0.0.1`, because `llama-server` sends remote provider models
(OpenCode, OpenRouter, NIM, ...) to the panel there.

Every request that does not come from the panel's own machine needs the panel token.
The panel creates it on first start in `mcp-secrets/panel-token` (or set `PANEL_TOKEN`).
On the other computer open the UI once as `http://100.64.0.5:8080/#panel-token=<token>`;
the browser keeps it and removes it from the address bar. Still use a network you trust,
such as your own Tailscale tailnet (see [SECURITY.md](SECURITY.md)).

**5. Check it (optional).**

```bash
python3 llama-cpp-integrations/verify.py llama.cpp
```

#### Arch Linux package

On Arch you can install it as a package instead of steps 1 to 4:

```bash
git clone https://github.com/MmuradC/llama-cpp-integrations.git
cd llama-cpp-integrations/packaging/aur
makepkg -si
```

```bash
systemctl --user enable --now llama-integrations-panel.service
llama-integrations-server -m model.gguf
```

For a GPU build, run `LLAMA_CMAKE_FLAGS="-DGGML_CUDA=ON" makepkg -si` (or `-DGGML_VULKAN=ON`).

## Using remote models (API keys)

The package lets you chat with models hosted by other companies next to your local
ones. Those services charge for their API (some have a small free tier), so each one
needs **your own API key**. The key is a long secret string you create in your account
on the provider's website, usually under "API keys" or "Developer". Nothing works
without it, and the package never sends your keys anywhere except to that provider.

**1. Get a key.** Sign up with the provider you want and create an API key. Copy it
right away; most sites show it only once. Treat it like a password: do not paste it
into chats, issues or screenshots, and revoke it on the provider's site if it leaks.

**2. Enter it in the web UI.** Open the UI (`http://127.0.0.1:8080`), then the right
bar (the round integrations mark on the right edge), then **Providers**, and pick the
provider. Under **"<provider> API key"** paste the key and press **Save**. The badge
changes from *not set* to *configured*. The key is written to a file on the machine
that runs the panel, and it is never sent back to the browser, so you cannot read it
again there; to replace it, save a new one.

**3. Pin the models you want.** The provider's page lists what its API offers. Pin the
models you plan to use; the page says whether a pinned model then shows up in the
chat's model list. Pick one there as you would a local model.

| Provider | Notes |
|---|---|
| OpenCode, OpenRouter, NVIDIA NIM, Z.ai | Own pages with usage figures where the provider publishes them |
| Evren | An OpenAI-compatible endpoint: also put its base URL in `evren.url` next to the key |
| Groq, SambaNova, Cerebras | Open-weight models on fast hardware; small free tiers or trial credit |
| Claude, ChatGPT, Gemini, Muse, Grok, MiMo, Qwen, Kimi, DeepSeek | Under **Other Models**: a live model catalogue and pins, one key file each |

**Where the keys are kept.** One file per provider, named `<provider>.key` (for example
`opencode.key`), in the panel's secrets folder:

| System | Folder |
|---|---|
| Linux | `~/.config/mcp-secrets` (follows `XDG_CONFIG_HOME`) |
| macOS | `~/Library/Application Support/mcp-secrets` |
| Windows | `%APPDATA%\mcp-secrets` |

The NVIDIA NIM key is `nvidia-nim.key` in the folder above that. You can also create a
key file by hand (only the key, one line, nothing else); it is read on the next
request, no restart needed. With `PANEL_CONFIG_DIR` set, the folder is
`$PANEL_CONFIG_DIR/mcp-secrets`.

**Troubleshooting**
- **Save is refused when you use the UI from another computer.** On purpose: keys can
  only be changed from the machine that runs the panel. Enter them in a browser on that
  machine, or list your laptop's address in `PANEL_TRUSTED_KEY_HOSTS` (see
  [docs/configuration.md](docs/configuration.md)).
- **The badge says *configured* but the models do not load.** The provider rejected the
  key (wrong, expired or without credit). Create a new key and save it again.
- **A pinned model is missing from the chat's model list.** Not every provider's models
  can be chatted with yet; the provider's page tells which ones can.

## Documentation

| Guide | What is in it |
|---|---|
| [Build from source](docs/install.md) | Arch package, Linux, macOS, Windows, GPU, uninstall |
| [Configuration](docs/configuration.md) | settings, ports, services, https |
| [Troubleshooting](docs/troubleshooting.md) | common errors and known limits |
| [Tests](docs/testing.md) | Python, UI and browser checks |
| [Changelog](CHANGELOG.md) | what changed in each release |

Linux x86_64 is the platform it is developed and tested on. For macOS and Windows,
the release workflow builds the archives and starts the panel from each, and the
installer and overlay tests run on all three; the browser checks in `tests/e2e` have
only been run on Linux.

## Contributing

Bug reports and suggestions are welcome through
[GitHub Issues](https://github.com/MmuradC/llama-cpp-integrations/issues).

## Acknowledgements

- [llama.cpp](https://github.com/ggml-org/llama.cpp) and the ggml authors. This
  project is built on their work.

## License

[MIT](LICENSE). The files under `overlay/` derive from llama.cpp.

## Sponsor

If this project is useful to you, you can support its development on Kreosus.
Thank you!

[![Kreosus](https://kreosus.com/badge/sn1per10n.svg)](https://kreosus.com/sn1per10n?utm_source=kreosus_embed&utm_medium=badge&utm_campaign=sn1per10n)

## About this project

I made this as a university project. I mostly used Claude and DeepSeek LLMs,
which let me build much more in less time.

This project is still experimental. I need tests with results from people who
used it. When all errors are solved, it will be published as the first complete
version.
