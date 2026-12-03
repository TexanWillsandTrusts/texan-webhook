# Texan Messenger

Messenger processing is disabled by default. GET and HEAD /health remain available. Other traffic returns an empty 503 until the service owner explicitly enables processing.

## Restoration prerequisites

1. Confirm the intended Meta app, Facebook Page and existing conversation owner with a Meta app administrator. Confirm the Page has installed this app, the messages webhook subscription is required and the operator can perform the Page messaging task. Obtain a Page-scoped token with pages_messaging, the correct app secret and a newly matched challenge token through the normal issuer and protected hosting settings. Keep advertising, analytics, Instagram and other Page credentials separate.
2. Verify the designated AI Engine bot exists on the correct Texan site and has only approved public content, no customer or plan records, no other tools, and suitable log retention. Rehearse the fixed bot and its consented use with synthetic content. The adapter calls the vendor PHP API and accepts only a message and its digest. It exposes no WordPress account, arbitrary bot selector or generic AI Engine REST credential.
3. Place the WordPress plugin in a dedicated folder on staging. Activation creates a receipt table and schedules pruning. The WordPress configuration uses TWT_MESSENGER_ENABLED, TWT_MESSENGER_BOT_ID and a newly generated, independently revocable TWT_MESSENGER_SERVICE_TOKEN of at least 32 random bytes encoded as a string of at least 43 characters. The same service-only value is bound to WP_MESSENGER_SERVICE_TOKEN on Render. Set it in protected issuer/runtime settings. Keep the WordPress bridge disabled outside the authorized phase. Deliver all requests via HTTPS.
4. Bind META_APP_SECRET, META_VERIFY_TOKEN, META_PAGE_ID, FB_PAGE_ACCESS_TOKEN and the WordPress service credential to the Web Service. Keep MESSENGER_PROCESSING_ENABLED unset or false until approved synthetic end-to-end tests using the designated Meta test Page and staging bot demonstrate page identity, authenticated challenge, verified request bytes, receipt recovery, privacy controls and delivery. The default Node command remains npm start; use Node 24.
5. Activate only under the site's change process. Verify ordinary unsigned ingress is rejected with no side effects. Test a controlled issuer event against the designated staging or test Page. Disable by setting MESSENGER_PROCESSING_ENABLED=false and redeploying the service, then verify /health and the empty 503. Disable the WP adapter. Preserve receipt data for the retry window. Quarantine main revision 6a37ed4 is a separate rollback.

## Processing and receipts

The Node service verifies the Meta HMAC over the original request bytes before parsing JSON. It accepts active, non-echo events addressed to the configured Page. The WordPress adapter reserves a message digest in the existing site database before invoking the designated bot once. It does not store the original message, sender, destination or response in its receipt table. Hosting, WordPress security logging, AI Engine Insights, model vendor policies, Meta and backup retention need separate verification. Store service credentials outside source and logs.

A confirmed duplicate is acknowledged. A pending or uncertain send returns 503 without another AI call or reply. The operator must reconcile an uncertain delivery through the normal Meta control plane before taking any action. Events older than seven days are ignored. Pruning removes receipts older than eight days at the next daily WP-Cron run. Ensure scheduled pruning runs and preserve database receipts through recovery. A permanent restore to a snapshot that predates delivery can forget deduplication state. Keep ingress quarantined when restoring and reconcile first.

## Tests

Run npm test for the local HTTP contracts and php test/bridge.php for PHP 8.4 bridge contracts. The PHP harness uses an isolated SQLite fixture and strict WordPress/AI Engine test doubles. Also rehearse the plugin on a staging WordPress installation with its actual database, without contacting real customers.

The optional real-core rehearsal installs the plugin in a disposable local WordPress Playground with its SQLite database adapter. Install WordPress Playground CLI separately and run `python3 test/run-wp-rest-fixture.py /path/to/wp-playground-cli`. No real credentials, messages or AI service calls are used. The fixture validates REST registration, authorization, response metadata, one-time claiming, idempotent completion, database schema and scheduled pruning.
