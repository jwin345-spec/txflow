# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - Unreleased

### Added

- `TxManager`: persisted transaction lifecycle (`created`, `submitted`, `pending`, `included`,
  `confirmed`, `failed`, `replaced`, `dropped`) with a validated state machine.
- Write-ahead signing: nonce, hash and raw bytes are persisted before the first broadcast.
- Reconciliation of ambiguous send outcomes by hash and by sender nonce before any rebroadcast;
  rebroadcasts reuse the stored signed bytes and never re-sign.
- Confirmation tracking with reorg detection (receipt removed or block hash changed).
- Restart-safe nonce allocation derived from the store and the chain, nonce-gap detection and
  optional gap filling.
- `subscribe` (snapshot followed by ordered versions) and `waitFor` for UI status.
- `TxStore` contract with `MemoryTxStore` and `SqliteTxStore` (`better-sqlite3`), plus a shared
  conformance suite.
- `ChainClient`/`TxSigner` provider boundary with error normalization (`ProviderError`,
  `classifyRpcError`), viem adapters (`txflow/viem`) and a deterministic `SimulatedChain`
  (`txflow/testing`).
