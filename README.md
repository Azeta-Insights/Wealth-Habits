# Wealth Habits

A personal financial literacy web application for Nigerian bank account holders that converts bank SMS alerts, spreadsheet exports, and PDF/image statements into structured spending insights with a **"Need vs. Want"** reflection workflow.

## Architecture

- **Frontend (`src/` → `dist/client/`)**: React 19, TypeScript, Tailwind CSS, and Vite PWA.
  - Parses CSV statements, hardened OOXML `.xlsx` workbooks (Web Worker + `fflate`), structured selectable-text bank PDFs (including OPay), and Nigerian bank SMS alerts directly in the browser.
  - Supports local PIN-protected offline storage (`IndexedDB` / encrypted local cache) and a sequential review screen before saving transactions.
- **Backend (`server.ts`, `server/` → `dist/server/server.cjs`)**: Express 5 server.
  - Serves `dist/client/` static assets in production (with Vite middleware in development).
  - Exposes `GET /api/health` and `POST /api/parse-statement` for server-side AI OCR and fallback PDF/image statement parsing via Gemini.
- **Authentication & Cloud Storage**:
  - **Firebase Authentication** (Google Sign-In, Email/Password, and optional Guest mode).
  - **Cloud Firestore** with owner-scoped security rules (`firestore.rules`) validated by emulator tests (`scripts/firestore.rules.test.ts`).
- **Server-Side Statement Security**:
  - `POST /api/parse-statement` verifies Firebase RS256 ID tokens on the server (`server/firebaseTokenVerifier.ts`), enforces CORS origin allowlists, per-IP and per-UID rate/concurrency limits, and strict payload/magic-byte validation before invoking Gemini with the server-side `GEMINI_API_KEY`.

## Environment Setup

Copy `.env.example` to `.env.local` (never commit `.env*` files):

- **Server-side secret (required for AI PDF/image parsing):** `GEMINI_API_KEY` — read exclusively by Express; never expose with a `VITE_` prefix.
- **Server runtime/security variables:** `NODE_ENV`, `PORT`, `APP_URL`, `ALLOWED_ORIGINS`, `FIREBASE_PROJECT_ID`, `ALLOW_ANONYMOUS_STATEMENT_PARSING`, and optional `STATEMENT_*_RATE_LIMIT` overrides.
- **Firebase web configuration:** Provided via `firebase-applet-config.json` with optional `VITE_FIREBASE_*` overrides (public web client identifiers, not privileged secrets).

## Commands

```bash
# Clean reproducible dependency install
npm ci

# Local development server (Express + Vite middleware on port 3000)
npm run dev

# Unified TypeScript type-checking (client, server, Vite config, and test scripts)
npm run lint

# Run all 15 offline verification suites (unit, import, integrity, and security)
npm test

# Run focused security suites (API auth/rate-limiting, hardened Excel, field validation)
npm run test:security

# Production build (frontend -> dist/client/, backend -> dist/server/server.cjs)
npm run build

# Run production bundle isolation & runtime smoke test (requires `npm run build` first)
npm run test:production-smoke

# Start production server
NODE_ENV=production npm start

# Run Firestore security rules emulator tests via pinned firebase-tools@15.38.1
# Note: Requires Java 21 (CI workflows must provision Java 21 before executing this command)
npm run test:rules

## Development Workflow

Application changes are developed on feature branches, tested through GitHub Actions, and merged into main through pull requests.
```
