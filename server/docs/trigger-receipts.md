# Durable trigger execution receipts

A caller can lose the result of a committed agreement trigger. Retrying a payment, penalty, or other stateful operation can then apply the same transition twice. An authenticated internal caller can pass `{ operationKey }` as the fourth argument to `triggerAgreement` to recover the original committed outcome.

The call uses the existing trigger authorization policy on each attempt. A key belongs to one agreement and one authenticated `(orgId, sub)` pair. Key matching is case-sensitive. Submit the same request with the same key to recover the original JSON result, state when returned, and events. Reusing a live key with a different request produces `TRIGGER_OPERATION_CONFLICT`. Distinct keys represent distinct operations. Eligible unkeyed calls continue to execute on each invocation. Transport support for operation keys is a separate change.

APAP compares the submitted JSON before applying template defaults. Object member order is ignored and array order is significant. Omitted fields and explicitly supplied defaults are distinct. A replay can read a committed receipt without loading the template. On a miss, APAP loads the template before opening the transaction and checks the receipt and template selection again under the agreement row lock. A selection change restarts preparation after the lock is released. If three attempts observe changes, APAP reports `TRIGGER_TEMPLATE_CHANGED` and the caller can retry.

The receipt and any agreement state update commit together. This includes stateless results, which can commit a receipt without writing agreement state. Results use PostgreSQL `json`, as agreement state does, so JSON string escapes survive storage and replay. A failed transaction can be retried. The guarantee covers committed PostgreSQL outcomes and result recovery. Effect delivery and A2A task history have their own lifecycles.

## Proposed replay policy after supersession

Upstream blocks new execution on superseded agreements. This includes unkeyed calls and keyed requests with no live receipt. Both paths recheck agreement status while holding the row lock before they execute or update state. [PR #546](https://github.com/accordproject/apap/pull/546)

Pending maintainer approval, an authorized caller can still recover an equivalent request's live committed receipt after supersession. That includes a receipt found on the locked recheck when a concurrent attempt committed before supersession. Recovery leaves agreement state and the receipt unchanged. A different request under the same live key still conflicts, and an expired key goes through the fresh-execution guard.

## Provisional limits and maintenance

- A receipt expires 24 hours from recording, measured by PostgreSQL. Replays leave the deadline in place. Sending the same key after expiry can execute a new operation on a triggerable agreement. Agreement deletion removes its receipts.
- A key contains 1 to 128 characters from `A-Z`, `a-z`, `0-9`, `.`, `_`, `~`, and `-`. The serialized authenticated identity is limited to 1 KiB. Keyed requests accept JSON with a maximum nesting depth of 100. A serialized result over 1 MiB fails the keyed transaction.
- The fingerprint and stored result use format version 1. Keep existing readers compatible with live receipts when changing that format.
- Apply the migration with `npm run db:migrate` from `server/`. After building the server, schedule `npm run db:prune-trigger-receipts` with the server's PostgreSQL connection configuration. The command removes at most 1,000 expired rows per invocation. Schedule it often enough to keep up with expiry, repeating when it reports a full batch. Expiry takes effect at lookup even if cleanup has fallen behind.
- Use a fresh disposable database to test the regenerated migration if a previous draft of `0003` was already recorded in its migration journal.

These limits and the identity namespace are proposed for the reference implementation. Receipt migration `0004` follows upstream's legal-context migration `0003`. The task-store PR needs regeneration on current upstream as well. Whichever PR lands second should regenerate against the merged journal and snapshot, with a timestamp after the last applied migration. [Issue #417](https://github.com/accordproject/apap/issues/417) · [PR #423](https://github.com/accordproject/apap/pull/423)

## Local PostgreSQL verification

Create a disposable local database named `apap_trigger_receipts_test` and apply the server migrations with `POSTGRES_URL` pointing to it. Set `APAP_TRIGGER_RECEIPTS_TEST_DATABASE_URL` to the same local URL and run `npm test -- --runInBand services/triggerReceipts.postgres.test.ts` from `server/`. The suite creates synthetic agreements and templates and exercises expiry cleanup against this dedicated database.

Receipt preparation unit tests run in the normal Jest suite without PostgreSQL. A separate CI change can provision a disposable database in the PostgreSQL 18 smoke job, apply migrations, and run the integration suite with that database URL.
