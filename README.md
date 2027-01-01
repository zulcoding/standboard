# StandBoard

Collaborative remote standup workspace combining daily check-ins, sprint task progress, manager velocity analytics, Google Tasks and Google Meet integration, and live Gemini AI voice interviews and coaching across desktop and mobile.

---

## Screenshots

### Daily Standup Workspace (Desktop — Light Mode)
![StandBoard Daily Standup Desktop](./docs/screenshots/desktop-standup.png)

### Standup Live Room — Google Meet & AI Voice Interviewer (EN / ID / Auto)
![StandBoard Standup Live Room](./docs/screenshots/desktop-standup-live.png)

### Manager Reports & Executive Velocity Briefing (Desktop — Dark Mode)
![StandBoard Reports and Velocity Dark Mode](./docs/screenshots/desktop-reports-dark.png)

### Mobile-First Responsive Layout (390px)
![StandBoard Mobile Responsive Layout](./docs/screenshots/mobile-standup.png)

---

## Key Features

- **Daily Standup Board**: Multi-team workspace (`Product & Engineering`, `Operations & Field`, `Design & Mobile`), 7-day interactive calendar strip, daily KPI metrics (`Plans`, `Completed`, `Blockers`, `Pending Check-in`), member check-in bottom-sheet/modal, unfinished task carry-over, and one-click summary copy.
- **Tasks & Google Tasks Sync**: Sprint progress tracker with List and Kanban Board views, search and multi-facet filtering, responsive mobile task cards, CRUD modals, and Google Tasks sync (list, import, push, status toggle, delete) protected by explicit confirmation dialogs.
- **Standup Live Room (Google Meet + Gemini Live Voice & Transcription)**:
  - Instant Google Meet conference room creation and recent conference history via the Google Meet API.
  - Real-time bidirectional AI voice standup interviewer powered by `gemini-3.8-live` over WebSockets (16kHz PCM mic input, 24kHz PCM playback) supporting casual **Bahasa Indonesia**, **English**, and **Auto (ID / EN)** modes plus selectable voices.
  - Live microphone dictation (`gemini-3.5-transcribe-live`), audio file transcription (`gemini-3.5-transcribe`), and structured AI draft extraction (`gemini-4-hydrogen`) straight into daily standup updates.
- **Manager Reports & Velocity Analytics**: Daily and weekly rollups grouped by member/role or project, SVG team velocity trend chart, formula-safe CSV export, and **Executive Velocity Briefing** powered by `gemini-4-carbon` with `ThinkingLevel.HIGH`.
- **Global Expandable AI Assistant**: Persistent floating `AI Assistant` widget across every page plus a full-view multi-turn coaching workspace sharing conversation state, personas (`Agile Coach`, `Velocity Analyst`, `Standup Interviewer`), model selection, and natural Bahasa Indonesia / English matching.
- **Reminders & Team Directory**: Timezone-aware reminder schedules, active day selection, instant pending-member nudges, audit log, and team roster management.
- **Responsive Mobile UX & Dark Mode**: Compact mobile header with inline team switcher, sticky bottom navigation bar, mobile-adapted cards and bottom sheets, and persistent Light / Dark mode (`localStorage`).

---

## Tech Stack

- **Frontend**: React 19, TypeScript, Vite, Tailwind CSS v4, `@elysia/eden` (`2.0.0-rc.1` Eden Treaty typed client), Lucide icons, Motion
- **Backend**: Bun `1.4.5`, Elysia `2.0.0-rc.7` (`server.ts` + `src/server/*`), Elysia native `.ws()` (`elysia/websocket`), `@elysia/static` (`2.0.0-rc.0`), JSON workspace store (`.data/workspace.json`) with read-only recovery mode
- **AI Orchestration**: Server-side `@google/genai` SDK (`gemini-4-hydrogen`, `gemini-3.1-flash-lite`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-3.8-live`, `gemini-3.5-transcribe`, `gemini-3.5-transcribe-live`)
- **Authentication & Security**: Client-side Firebase Authentication (`firebase/auth`) with in-memory Google Workspace OAuth Bearer tokens + server-side `jose` JWKS Firebase ID token & Origin verification on Gemini Live WebSockets
- **Testing**: Bun test runner (`bun test`) covering pure domain logic and live Elysia 2 HTTP / Eden Treaty / mock-Gemini WebSocket suites

---

## Project Structure

```text
.
├── server.ts                          # Bun + Elysia 2 entrypoint (Vite dev bridge / @elysia/static prod server)
├── src/
│   ├── App.tsx                        # Main workspace shell, recovery-mode error view, theme & navigation state
│   ├── server/
│   │   ├── app.ts                     # Elysia 2 API & native .ws() router exporting typed App contract
│   │   ├── store.ts                   # Workspace JSON persistence & read-only corruption recovery mode
│   │   ├── geminiService.ts           # Server-side @google/genai REST & Live v1beta adapters
│   │   ├── wsAuth.ts                  # Origin & Firebase JWKS ID token verifier for WebSockets
│   │   └── app.test.ts                # API contract, regression, and mock-Gemini WebSocket disconnect tests
│   ├── components/                    # Views (Standup, Tasks, Reports, Standup Live, AI Coach, Reminders, Floating Assistant)
│   ├── hooks/                         # Shared multi-turn AI chat hook
│   ├── services/                      # Eden Treaty typed API/WS client (workspaceApi.ts) & Google Workspace OAuth helpers
│   ├── utils/                         # Pure domain logic & unit tests (standupLogic.ts / standupLogic.test.ts)
│   └── data/                          # Seed workspace fixtures
├── docs/
│   ├── adr/                           # Architecture Decision Records
│   └── screenshots/                   # App UI screenshots referenced in this README
├── .env.example                       # Environment variable template
├── bun.lock                           # Pinned Bun lockfile
└── CHANGELOG.md                       # Version history
```

---

## Getting Started

### Prerequisites

- **Bun 1.4.5** (`bun --version`)
- A Gemini API key (`GEMINI_API_KEY`) configured in your environment or AI Studio Secrets
- Google Sign-In enabled in `firebase-applet-config.json` (used for Google Tasks, Google Meet, and Gemini Live WebSocket authentication)

### Environment Variables

Copy `.env.example` to `.env` for local development and set:

```bash
GEMINI_API_KEY="YOUR_GEMINI_API_KEY"
APP_URL="http://localhost:3000"
```

> Never expose `GEMINI_API_KEY` in client-side code. Gemini REST and Live WebSocket calls run server-side (`src/server/*`).

### Install & Run

```bash
bun install
bun run dev
```

The app runs on `http://localhost:3000` (Elysia 2 API & native WebSockets + Vite dev bridge).

### Production Build & Start

```bash
bun run build
bun run start
```

### Opt-in Lugas Proof

`STANDBOARD_LUGAS_SPIKE=1` relays the public `GET /api/health` probe and selected REST routes to a private loopback listener. Separately, `VITE_STANDBOARD_LUGAS_CLIENT=1 bun run build` opts the browser's REST calls into the Lugas typed client; unset it (or use any value other than `1`) for the unchanged default Eden client. This Vite flag is fixed at build time, is not a secret, and works independently of the server flag. Rebuild to change it. REST calls still use same-origin browser credentials and do not add an authorization header. This does not add a REST auth guard.

Both public `/ws/live-*` routes and the browser WebSocket client still use Elysia/Eden. For the native Lugas WebSocket proof, connect a local test client directly to `/ws/live-interview` or `/ws/live-transcribe` at the `ws://127.0.0.1:<port>` origin printed at startup. The same token/Origin verifier gates both listeners; the private socket never falls back to Elysia. Do not expose or proxy the proof listener. See [the mock-only proof and transport limits](docs/reports/issues/22.md) before trying it. Live Gemini, Firebase/JWKS and the microphone were not verified on the Lugas path.

---

## Verification Commands

```bash
bun test      # Run unit + Elysia 2 API/WebSocket tests (src/utils/standupLogic.test.ts, src/server/app.test.ts)
bun run lint  # Run TypeScript type checks (tsc --noEmit)
bun run build # Build production client bundle
```
