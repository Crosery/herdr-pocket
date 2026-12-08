# v0.3.13 Harness Registration Ledger: DevEco Code (`deveco`)

## Scope

- Registers `deveco` (`DevEco Code`) across protocol (`harnessRegistry`, `slash`, `modelsMeta`), `hostd` (`create`, `sessionRestore`), `relay` (`lookup`), Desktop (`vendorLook`), and Mobile (`harness`), aligned with Uniflo's OpenCode-family `deveco` adapter.
- Preserves `UNIFLO_HARNESS_IDS.length === 33` compatibility while providing full CLI launcher (`deveco`), fallback session resume (`deveco --session <id>`), slash command catalog, model/thinking switching, and argv inference (`@deveco/deveco-code`).
