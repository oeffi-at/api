# modules/shared

Cross-module read-model reference DTOs (`reference-dtos.ts`: `ProviderRef`,
`OperatorRef`, `ModeRef`) — the narrowed shapes `modules/operators` and
`modules/lines` hand to `modules/disruptions` and `api/v1/*` when embedding
an operator/mode in another entity's response (ADR-0002 point 1). Kept
deliberately minimal — only what has ≥2 real consumers today; not a
dumping ground for speculative shared types.
