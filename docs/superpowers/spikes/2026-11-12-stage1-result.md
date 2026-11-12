# Stage 1 result: Medplum parity (2026-11-12)

Spec: `docs/superpowers/specs/2026-11-09-full-fhir-store-design.md`, stage 1. Plan 4, Task 1.

- **Run:** `vitest run --project integration tests/integration/parity` on the local Medplum 5.2.14. The Medplum side ran in `ga-test-parity`; the store side ran on a temporary store.
- **Result:** 16 test files, 618 tests passed, 0 failed (on commit f2adb89, after plan 4's store changes)
- **Inventory** (`tests/integration/parity/INVENTORY.md`, Medplum 5.2.14 record tests in scope):
  - 575 ported;
  - 579 skipped, each with its reason. The skips are Medplum platform internals, plus the 368 workflow and platform operation rows plan 1 left for plan 4. Those are now final: not a record-store feature (spec non-goals), or Binaries kept as files.
  - 0 left for a later plan.
- **Deliberate differences:** listed in `src/store/README.md`, "Deliberate differences from Medplum". The owner approved all 49 on 2026-11-12 (plan 4, Task 1, Step 4).
