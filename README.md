# Texan Messenger webhook

A signed Messenger event can request a reply from the Texan WordPress AI Engine. The service uses Node 24. Run `npm test` with synthetic fixtures before release.

## Runtime settings

Set `META_APP_SECRET`, `META_VERIFY_TOKEN`, `AI_ENGINE_BEARER_TOKEN` and `FB_PAGE_ACCESS_TOKEN` using the hosting provider’s secret settings. Configure the same subscription verification token in the Meta app. Configure `WEBHOOK_RECEIPT_DIR` as a dedicated directory on a persistent filesystem. Run one service instance with this directory. Set `PORT` if the host requires a nondefault port. Use Node 24 and the `npm start` command.

The service verifies a signature over the bytes received before parsing the event. It accepts signed text messages within a seven-day delivery window. The receipt database stores a hash of the message ID, its processing state and a timestamp. Inbound bodies, replies and sender IDs are processed in memory. Review infrastructure access log settings separately.

A duplicate delivered after a confirmed send is acknowledged. A competing delivery or unconfirmed send is deferred without a second send. An operator must reconcile unresolved delivery with Meta before retrying. The service cannot safely infer whether a provider accepted a timed-out request. Losing the receipt database before the end of its retention window removes duplicate protection for that interval, so keep it through restarts, maintenance and rollbacks.

Use local synthetic tests for a signed delivery and for rejected, duplicate and interrupted requests. Before restoring traffic, verify the dedicated credentials, matching Meta subscription, persistent volume and supported Graph API configuration. Keep the service suspended if the integration has been retired.
