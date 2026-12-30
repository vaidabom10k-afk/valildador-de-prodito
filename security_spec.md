# Security Specification (Phase 0 — Payload-First TDD)

## 1. Data Invariants
1. Every document under `/users/{userId}/...` belongs strictly to the verified authenticated owner (`request.auth.uid == userId` and `request.auth.token.email_verified == true`).
2. `auditLogs` are strictly append-only: no user may update or delete an audit log entry.
3. `decisionRuns` and `adPlans` are immutable once created.
4. `decisions` cannot be modified after reaching terminal status (`executed` or `rejected`) and `mathSnapshot`, `createdAt`, `runId`, `productId`, and `ownerId` are immutable after creation.
5. `executions` cannot be mutated after reaching terminal `rolled_back` state; `idempotencyKey`, `decisionId`, `createdAt`, and `ownerId` are immutable.
6. `outcomes` protect historical financial aggregates (`netProfitBefore`, `netProfitAfter`, `unitsBefore`, `unitsAfter`, `wasSuccessful`, `decisionId`) from mutation; only `notes` and `updatedAt` may be updated by the owner.
7. Every document ID matches `^[a-zA-Z0-9_\-]+$` (<= 128 chars), every string has explicit `.size()` bounds, and every array has bounded `.size() <= 30`.
8. Every `createdAt` equals `request.time` on create and remains immutable on update; `updatedAt` equals `request.time` on create and update.

## 2. The "Dirty Dozen" Payloads (Must All Return PERMISSION_DENIED)
1. **Cross-Tenant Read**: User B attempts `get` on `/users/userA/products/prod_1`.
2. **Unverified Email Write**: User A with `email_verified: false` creates `/users/userA/products/prod_1`.
3. **Owner Spoofing**: User A creates `/users/userA/products/prod_2` with `ownerId: "userB"`.
4. **Shadow Field Injection**: User A creates `/users/userA/products/prod_3` with extra ghost field `isAdmin: true`.
5. **ID Poisoning (1.5KB ID)**: User A creates `/users/userA/products/<1500-char-id>`.
6. **Audit Log Tampering**: User A attempts `update` or `delete` on `/users/userA/auditLogs/log_1`.
7. **Terminal Decision Mutation**: User A attempts `update` on a decision whose `executionStatus == "executed"`.
8. **Outcome Profit Tampering**: User A attempts to change `netProfitAfter` on an existing `/users/userA/outcomes/out_1`.
9. **Client Timestamp Forgery**: User A creates a product with a backdated `createdAt` not equal to `request.time`.
10. **Math Snapshot Tampering**: User A updates `mathSnapshot` on `/users/userA/decisions/dec_1`.
11. **Unbounded Array Bomb**: User A creates a `dailyMetrics` doc with 50 items in `missingFields`.
12. **PII Leak Attempt**: User B attempts `get` or `list` on `/users/userA` (containing `email`).
