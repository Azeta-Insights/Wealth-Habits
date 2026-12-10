# Wealth Habits — Dependency Security Tracking Register

**Status:** Accepted temporary deferrals (unresolved — tracked for upstream remediation)  
**Review date:** 10 December 2026  
**Repository:** `Azeta-Insights/Wealth-Habits`  
**Branch:** `main`

> **Notice:** The items recorded in this register are **accepted temporary deferrals, not resolved vulnerabilities**. They remain open for tracking and must be reassessed as soon as stable upstream fixes are published.

---

## 1. `@grpc/grpc-js`

- **Installed version:** `1.9.16`
- **Earliest patched version:** `1.13.6`
- **Severity:** High (`GHSA-m9gg-hp2v-232j`, `<1.13.6`) and Low (`GHSA-f596-whhp-79r4`, `<1.13.6`)
- **Dependency classification:** Transitive production dependency
- **Affected dependency path:**
  ```text
  firebase@12.19.0
  ├─ @firebase/firestore@4.17.2 (exact pin)
  │  └─ @grpc/grpc-js@1.9.16 (~1.9.0)
  └─ @firebase/firestore-compat@0.4.14 (exact pin)
     └─ @firebase/firestore@4.17.2 → @grpc/grpc-js@1.9.16 (~1.9.0)
  ```
- **Current exposure assessment:** No identified browser bundle or Express backend usage. `@firebase/firestore` resolves its WebChannel/HTTPS browser entrypoint for Vite builds, and `server.ts` / `server/` do not import Firebase or gRPC packages. Current usage in this repository is limited to Node-based Firestore Emulator test tooling (`scripts/firestore.rules.test.ts` and test helpers), acting as a client against the local emulator, whereas both advisories affect gRPC server configurations.
- **Root cause:** `@firebase/firestore@4.17.2` pins `@grpc/grpc-js` to `~1.9.0` (`<1.10.0`), and no stable `firebase` release yet includes the patched `@grpc/grpc-js` range.
- **Decision & rationale:** Temporarily defer upgrade until a stable Firebase release includes the upstream dependency fix, avoiding unstable prereleases or unsupported overrides on a core auth/database SDK.
- **Prohibited workaround:** Do not force an npm override, run `npm audit fix --force`, or install a Firebase prerelease (`firebase@next`).

**Conditions to revisit:**
- A stable `firebase` release includes a patched `@grpc/grpc-js` version (`>=1.13.6`).
- A compatible `@firebase/rules-unit-testing` release is available for the target `firebase` major version.

**Required validation before accepting future upgrade:**
- Clean dependency installation (`npm ci`) and dependency-tree inspection (`npm ls @grpc/grpc-js firebase @firebase/firestore @firebase/rules-unit-testing --all`).
- Production dependency audit (`npm audit --omit=dev`).
- Full TypeScript checks (`npm run lint`), production build (`npm run build`), unit/verification suites (`npm test`), security suites (`npm run test:security`), production bundle smoke test (`npm run test:production-smoke`), and Firestore security rules tests (`npm run test:rules`).
- Manual Firebase Authentication and Firestore read/write verification.

---

## 2. `glob` / `minimatch` / Workbox

- **Installed versions:**
  - `glob@11.1.0` (earliest patched clearing all direct advisories: `14.0.6`)
  - `minimatch@10.2.6` (under `glob@11.1.0`; earliest non-vulnerable version cited by Dependabot: `11.0.10`)
  - `minimatch@5.1.9` (under `filelist@1.0.6`, conflicting major constraint in the same Workbox tree)
- **Severity:** Moderate advisories (`glob`: `GHSA-3g3m-2fjr-6pw4`, `GHSA-c6wh-w8c3-cv3g`; `minimatch`: `GHSA-g3hv-75wg-m249`, `GHSA-c859-jr93-m5j4`)
- **Dependency classification:** Transitive development / build-time dependencies (`devDependencies` only; absent from `npm audit --omit=dev`)
- **Affected dependency paths:**
  ```text
  vite-plugin-pwa@1.3.0
  └─ workbox-build@7.4.1
     ├─ glob@11.1.0 (^11.0.1)
     │  └─ minimatch@10.2.6 (^10.1.1)
     └─ @trickfilm400/rollup-plugin-off-main-thread@3.0.0-pre1
        └─ ejs@3.1.10
           └─ jake@10.9.4
              └─ filelist@1.0.6
                 └─ minimatch@5.1.9 (^5.0.1)
  ```
- **Current exposure assessment:** No identified production runtime usage. `workbox-build` invokes `glob` only at build time during service-worker generation against static patterns configured in `vite.config.ts`. No user-controlled input reaches `glob`, `minimatch`, or `filelist`.
- **Root cause:** `workbox-build@7.4.1` (currently latest) constrains `glob` to `^11.0.1` (`<12.0.0`) and `@trickfilm400/rollup-plugin-off-main-thread` to `^3.0.0-pre1`, preventing Dependabot from selecting patched major versions.
- **Decision & rationale:** Temporarily defer upgrade and retain `vite-plugin-pwa@1.3.0` and `workbox-build@7.4.1` until a compatible upstream Workbox release updates the affected dependency tree.
- **Prohibited workaround:** Do not force `minimatch@11` into `glob@11` (API-incompatible: `minimatch@11` replaced `RegExp` matchers with `Matcher`, breaking `glob@11`'s `instanceof RegExp` checks), do not apply untested major-version npm overrides, and do not downgrade via `npm audit fix --force`.

**Conditions to revisit:**
- A newer compatible `workbox-build` (and, if needed, `vite-plugin-pwa`) release updates the affected dependency tree.
- Dependabot or standard semver resolution can apply the update without unsafe overrides.

**Required validation before accepting future upgrade:**
- Clean dependency installation (`npm ci`) and audit (`npm audit`).
- Full TypeScript checks (`npm run lint`) and production build (`npm run build`).
- Verification of generated service-worker precache entries (`dist/client/sw.js`), Workbox runtime assets (`dist/client/workbox-*.js`), and `dist/client/manifest.webmanifest`.
- Full automated verification suites (`npm test`), security suites (`npm run test:security`), production bundle smoke test (`npm run test:production-smoke`), and Firestore rules tests (`npm run test:rules`).
- Manual PWA registration and offline caching verification.

---

## 3. Security Management Rules

1. **Preserve the passing GitHub Actions CI pipeline** (`.github/workflows/ci.yml`).
2. **No forced dependency upgrades:** Do not run `npm audit fix --force` or downgrade packages to silence alerts.
3. **No untested npm overrides:** Do not introduce `overrides` to bypass major-version dependency constraints without explicit review and full regression verification.
4. **Review Dependabot alerts manually:** Triage and review alerts rather than automatically merging dependency updates.
5. **Reassess deferred issues on stable upstream releases:** Review and schedule upgrades whenever stable upstream fixes for Firebase/Firestore or Workbox become available.
6. **Mandatory regression testing:** Any dependency upgrade affecting Firebase, authentication, Firestore, Vite, or Workbox requires the relevant automated and manual regression checks above before merging to `main`.

---

**Current decision:** No dependency changes authorised. Both issues remain accepted temporary deferrals tracked for upstream remediation.
