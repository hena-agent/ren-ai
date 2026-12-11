# Operational Alerts stay in Admin

Discord Alert cards and the daily and weekly Metrics Reports are removed. The Operator reads Metrics and active Alerts in Admin; there is no webhook secret, delivery outbox, delivery state or daily Report deadline.

Alerts remain durable application state. The health monitor reports changed conditions to the authenticated `POST /management/alerts`, which commits each raise or clear for the Admin page. Alert records survive actor replacement and are removed only when their condition clears or their owning record is removed.

This supersedes ADR-0025's Discord delivery paragraph and the Report glossary term; its anonymous Metrics totals decision is unchanged. It revises ADR-0026's store-work examples to metric-alert expiry and registration limits.
