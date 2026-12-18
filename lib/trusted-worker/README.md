# Trusted worker metadata and retained settings

The evaluator and realtime are trusted multitenant workers. `postgres.create`
reads their assigned roster's scheduling metadata with one set-based SELECT.
Ordinary role-targeted SELECT policies expose that metadata across tenants.
Clinical acquisition and checkpoint/output transactions retain the existing
explicit tenant and restore-window contracts. Public API and display identities
receive no new grants or policies.

The reader names four metadata tables of schema `nightscout`: `tenant_activity`,
`tenant_write_clock`, `tenant_settings` and `tenant_operator_policy`. The baseline
(`migrations/postgres/0008_grants.sql`) gives the group roles `nightscout_evaluator`
and `nightscout_realtime` SELECT on only the required columns and a SELECT policy
for each role (`trusted_worker_evaluator`, `trusted_worker_realtime`) on those
four tables. It grants no write, owner, credential or DDL access.
Worker assignment is enforced by the worker's existing pool/placement roster;
the trusted database identity intentionally does not attest the process's slice.
There is no SECURITY DEFINER function or per-tenant discriminator loop.

`scan(tenants)` returns current activity, settings/policy versions and the durable
write-clock pair. The evaluator compares that pair with the checkpoint it really
acquired. An unchanged tenant does no settings SQL or catalogue/grant inspection.
Due clinical timers use retained settings/inputs; their existing activity,
clinical/output and restore checks remain. A changed configuration is reloaded.
Realtime retains the effective entry while the registry base and retained
settings snapshot are unchanged, avoiding repeated environment construction.

The evaluator scans addressed tenants on input/control work and before checking
whether output is current. The producer and dispatcher retain fresh authority
checks across asynchronous suppression, receipt and commit boundaries. Settings
snapshots are reused only while persisted settings/policy versions and registry
source identity match; elapsed time alone does not invalidate them. Explicit
stream recovery clears selected snapshots and reconciles durable work. A dropped
hint cannot make an obsolete identity pass the per-use authority check.

`lifecycle` verifies the metadata contract at boot and explicit schema or
transport recovery. The maintained single-host streaming roles have no periodic
admission or full-roster settings refresh, including the selected fixed-v1
preview. The lifecycle API has no periodic verifier or deferred refresh hook.
Its AsyncResource is created outside tenant/request scope.
Operational verification is two fixed queries per worker check, independent of
roster size. It does not run once per tenant or enter a tenant job's operation
window. A refused query invalidates retained metadata/settings and refuses new
reads until operational verification succeeds. Addressed clinical or output
receipt work can retry that verification before entering a tenant window. Global and tenant
invalidation fence in-flight reads so an old completion cannot repopulate caches.
Closing drains the verifier/readers before the clinical connection is closed.

The restore policy checks retain the exact canonical PUBLIC tenant ALL
policy. They also admit explicit nonPUBLIC-role permissive SELECT USING(true)
policies with no WITH CHECK only when they cannot apply directly or through
membership to the restricted restore caller. This validates that
caller's isolation, not a universal whitelist for every database login. The baseline's
policies name the evaluator and realtime group roles only. Worker availability and generation
also fence in-flight computation, cached model eligibility and staged realtime
activation; operational recovery cannot make an older result current. A refused
metadata reconciliation propagates to the feed and retries its dirty hints.
