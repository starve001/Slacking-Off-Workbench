<p align="center">
  <img src="moyu-agent-workbench/public/nap.svg" width="120" alt="Nap, the black cat mascot napping on a textbook">
</p>

<h1 align="center">Moyu Agent Workbench (Slacking-Off Workbench)</h1>

<p align="center">
  <strong>Less busywork. More free time.</strong><br>
  摸鱼 Agent —— 认真处理琐事，理直气壮摸鱼。
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-v0.5.0-6f42c1" alt="version">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D18-339933?logo=nodedotjs&logoColor=white" alt="Node.js >= 18">
  <img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="Apache-2.0">
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey" alt="platform">
</p>

<p align="center">
  <a href="README.md">简体中文</a> ·
  <a href="moyu-agent-workbench/README.md">App & API guide (Chinese)</a> ·
  <a href="moyu-agent-workbench/docs/market.md">Market guide (Chinese)</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="SECURITY.md">Security</a>
</p>

An open-source, local-first AI campus assistant designed for **Chinese university students** (current version **v0.5.0**, *Resource Marketplace & Chat Experience Upgrade*). It brings your weekly timetable, assignment deadlines and an AI chat workspace together. The interface is in Simplified Chinese. Timetables, daily planning and the free-time score run locally without requiring a model API key.

![Campus home, free-time score, daily planning and deadline demo using sample data](assets/campus-demo.gif)

## Five core highlights

1. **Multi-turn AI chat**
   - A clean unified rounded composer inspired by ChatGPT and WorkBuddy: multi-turn conversation context, streaming output, Markdown rendering with syntax-highlighted code blocks and copy buttons.
   - `@` references workspace-relative paths or memories; `/` attaches skills and shortcuts (such as `/market`). Includes an expert-agent selector, model selector with connection testing, browser voice input and live run status.
   - Press `Enter` to send directly (no redundant confirmation prompts); `Shift + Enter` inserts a newline. Friendly messages for provider `503` errors, plus mobile and light/dark theme support. File writes, shell commands and MCP calls still require approval.
2. **Intelligent campus dashboard**
   - Builds the home view from your local timetable, current time and assignment due dates: today's plan, free-time slots, study/rest planning that avoids classes and reserves travel time, and deadline reminders.
   - Streamlined sidebar split into **Campus** and **Toolbox**, featuring the black-cat mascot Nap ("摸仔").
3. **Free-time ("slacking-off") index**
   - Computes a daily free-time index from available time windows and workload pressure, with transparent scoring breakdowns under **今日安排**. Everything is computed locally with rules, without sending your timetable to a model provider.
4. **Timetable screenshot import**
   - Select, drag-and-drop or paste a timetable screenshot. The image is sent to your chosen vision model **only** when you click **开始识别 (Start recognition)**.
   - Results open in an editable review view and merge only after you verify day/period/week-parity values and pass conflict checks. Manual course entry and ICS import/export are also supported.
5. **Unified resource marketplace (local-only)**
   - Manages four resource types: **Agent experts, Skills, Workspace presets (scenario bundles), and MCP connectors**, with 9 built-in campus starter resources.
   - Discovery, search, categories and filters, detail and permission views, "My Library", and a "Creator Center" (drafts, review submission, rejection & resubmission, updates, takedowns, plus local moderator review and reports).
   - **Installation is separated from activation**, with dependency resolution, enable/disable, uninstall (preserving business data), version upgrades and re-authorization, separate confirmation for high-risk permissions, and per-agent runtime permission isolation.
   - MCP connectors only attach to your own loopback MCP services, are toggled per tool, and require per-call approval; tokens live only in server process memory.
   - **Important:** In v0.5.0 the marketplace is strictly **local-only**. Publishing, reviews, ratings and moderation happen on your machine only. **There is no public online marketplace or cloud distribution service.** See the [market guide](moyu-agent-workbench/docs/market.md).

## Screenshots

All screenshots below use built-in sample courses and assignments, not personal data:

| Campus home (light theme) | Unified chat composer (dark theme) |
| :---: | :---: |
| ![Campus home](assets/campus-home.png) | ![Unified chat composer](assets/chat-composer.png) |
| **Local resource marketplace** | **Mobile layout** |
| ![Local resource marketplace](assets/marketplace.png) | ![Mobile preview](assets/mobile-preview.png) |

## Three-minute quick start

For prebuilt packages (ZIP archive or Windows EXE), download the latest assets from [**GitHub Releases**](https://github.com/starve001/Slacking-Off-Workbench/releases/latest).

**Prerequisite:** Node.js **18 or newer** (some browser automation features require Node 22+). The web app has **zero runtime dependencies**, so `npm install` is not needed to run the web version.

```bash
git clone https://github.com/starve001/Slacking-Off-Workbench.git
cd Slacking-Off-Workbench/moyu-agent-workbench
npm start
```

1. **Open the app:** Visit `http://127.0.0.1:3080` in your browser.
   - Packaged archive: unzip `moyu-agent-workbench-v0.5.0.zip` and double-click `start.bat` on Windows (or run `./start.sh` on macOS/Linux). Run `npm run build:zip` locally to build this archive.
2. **Add timetable and deadlines:** Open **我的校园 → 课程表**, set the Monday of week 1 and add courses manually or import an ICS file (or paste a screenshot and choose a vision model, then review and merge). Add assignments and due dates under **作业清单**.
3. **Plan and chat:** Check the free-time index, **今日安排** and **帮我规划** on the home page. The default **本地模拟 (mock)** is a rule-based offline demo; click the model name at the bottom-right of the composer to switch models and test the connection. Type `/market` to open the marketplace and try **实验报告工作台** (install dependencies, review permissions, enable it, then click **去使用** — the draft waits in the composer until you press `Enter`).

Composer shortcuts: `@` to add context, `/` for skills and shortcuts, arrow keys plus `Enter`/`Tab` to select, `Esc` to dismiss, `Shift + Enter` for a newline, `Ctrl/⌘ + K` to search chats, `Alt + N` for a new chat. `@` references a workspace path rather than uploading a file.

## Model configuration

The default `mock` preset runs offline rule-based replies with no network calls or API keys. To connect a real model:

- **Local Ollama (offline, no key):** Install Ollama, run `ollama pull qwen2.5:7b` and keep Ollama running. Choose **本地 Ollama** in the model selector, click **测试连接 (Test connection)**, then apply.
- **Cloud OpenAI-compatible providers:** API keys are read **only from environment variables of the server process**. They are never written to config files, logs or browser storage. Set the matching variable in the same terminal before running `npm start`:

  | Provider preset | Environment variable | Default model example |
  | --- | --- | --- |
  | Tencent Hunyuan | `HUNYUAN_API_KEY` | `hunyuan-turbo` |
  | Zhipu GLM | `ZHIPU_API_KEY` | `glm-4-flash` |
  | SiliconFlow | `SILICONFLOW_API_KEY` | `Qwen/Qwen2.5-7B-Instruct` |
  | Volcano Ark / Doubao | `ARK_API_KEY` | `doubao-seed-1-6-lite-251015` |
  | Alibaba Model Studio / Qwen | `DASHSCOPE_API_KEY` | `qwen-plus` |
  | DeepSeek | `DEEPSEEK_API_KEY` | `deepseek-chat` |
  | Moonshot / Kimi | `MOONSHOT_API_KEY` | `kimi-k2.5` |
  | Custom OpenAI-compatible endpoint | `CUSTOM_API_KEY` | Specify your model name |

  Example for Windows PowerShell (current terminal session only):

  ```powershell
  $env:ZHIPU_API_KEY = "paste-your-key-here"
  npm start
  ```

  Check each provider's console for valid model IDs, quotas and required model activation. Custom remote endpoints do not receive your key by default (to prevent credential leakage). Restart the server after setting an environment variable, then use **测试连接** in the model selector. Switching models or endpoints never mixes old conversation context into the new session.

## Project layout

```text
Slacking-Off-Workbench/
├── moyu-agent-workbench/        # Core app (zero runtime dependencies: Node.js server + vanilla frontend)
│   ├── server.js                # Local HTTP/SSE server and approval gate (127.0.0.1:3080 by default)
│   ├── lib/                     # Agent loop, dialogue, streaming, model adapters, market, timetable & planner
│   ├── public/                  # Frontend UI, cat logo (nap.svg), composer, dashboard and market assets
│   ├── config/  skills/  data/  # Config, built-in skills and example profile (personal local data excluded)
│   ├── docs/market.md           # Detailed local marketplace guide (Chinese)
│   ├── scripts/build-zip.js     # Zero-dependency ZIP packager (generates start.bat / start.sh)
│   ├── test/  eval/             # Node tests and task-level agent evaluation
│   ├── desktop/                 # Optional Electron shell (devDependencies only)
│   └── package.json             # App version and npm scripts
├── assets/                      # README demo GIF and product screenshots (sample data only)
├── references/                  # Standalone notebook lab-report workflow doc (not the web app entry point)
├── scripts/  tests/             # Root Python tooling (notebook / LMS) and pytest tests
├── designs/  evals/  examples/  # Design documents, evaluation data and examples
├── SKILL.md                     # Root notebook skill (also registered as an agent skill)
├── ATTRIBUTION.md               # Open-source credits and origin notes
├── SECURITY.md  LICENSE         # Security policy and Apache-2.0 license
├── README.md  README.en.md      # Chinese and English home pages
└── CHANGELOG.md                 # Historical release notes
```

## Additional campus & toolbox capabilities

- **Chaoxing course manager (local):** Manage manually entered or imported courses and assignments (due/overdue counts, status and scores, JSON import/export, official course links). Does not accept passwords or cookies, does not log in or scrape, and never auto-submits homework.
- **Course-progress runner:** Platform adapters, progress state machine, resumable runs and captcha handoff to a human; advances progress only and never changes grades or issues certificates.
- **Lab-report runner:** Notebook SOP with placeholder and privacy gates and traceable conclusions (see [`references/jupyter-lab-report.md`](references/jupyter-lab-report.md) and the root `SKILL.md` skill).
- **Thesis / competition helpers:** Claim/evidence-driven workflows, number freezing, citation checks and independent review.
- **Deal watcher (read-only):** Read-only checks of V2EX deals, public deal lists and price aggregations with keyword matching, deduplication and value scoring. Anti-bot blocks are reported honestly as `blocked`; no login, ordering or coupon claiming.
- **Optional Electron desktop shell:** `npm run desktop:dev` and `npm run desktop:build` (requires `npm install` for devDependencies; not needed for the web version).

## Privacy & security

- **Loopback by default:** Binds to `127.0.0.1` with Host allowlisting, Origin checks, session tokens and security headers (CSP). Do not expose the service directly to the public internet.
- **Credentials stay in memory:** Model API keys are read only from server environment variables; MCP tokens are kept only in process memory and never written to market records. Workspace path sandboxing protects filesystem boundaries and refuses secret-key files.
- **Explicit approvals:** File writes, shell commands, MCP tool calls and high-risk permissions require user approval bound to the exact action parameters.
- **Personal data excluded from Git:** Local profiles, timetables, market state and run traces (`profile.json`, `data/timetable.json`, `*.local.json`, `runs/`, `browser-profile/`, `.env*`) are ignored by `.gitignore`. Never commit them.
- **Screenshot care:** Timetable images are sent to your chosen provider only when you click **开始识别** — crop student IDs and names first. Report security or privacy issues privately as described in [SECURITY.md](SECURITY.md).

## Roadmap (planned, not in v0.5.0)

The following items are future directions, **not delivered features in v0.5.0**:

- Turning group notices and homework screenshots into confirmed task items.
- Course-material review and mistake-review workspaces.
- Richer desktop notifications and class reminders.
- Local backup and restore export.
- Longer-term exploration of cross-device sync or community distribution (the current marketplace remains strictly local).

## License & attribution

Released under the [Apache License 2.0](LICENSE). See [ATTRIBUTION.md](ATTRIBUTION.md) for upstream projects referenced in design, adapter contracts and workflow sources, and [CHANGELOG.md](CHANGELOG.md) for version history.
