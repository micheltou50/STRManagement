# Connect Max AI

After signing in to StayOps as the owner, open **Settings → Integrations → Max AI**.
Select **Generate connection key**, then **Copy connection key**. Paste it into
**Max → Connected Apps → StayOps → Connection key** and select **Connect StayOps**.
Use **Check access** in Max to verify the connection.

The key is available only on the current screen and clears after copying,
leaving Integrations, or signing out. StayOps does not save it in browser storage.
Generating another key replaces the previous one. **Revoke access** immediately
invalidates the current source key; a new key is needed to reconnect.

## Supported access

Max can read owner properties, bookings, turnover, cleaners, maintenance,
inventory, expenses and notes. Supported edits are booking and turnover notes,
maintenance description/contractor/date, inventory stock/threshold/unit, and note
content. The connection does not create or delete records or change booking
dates, prices, cancellations or cleaner assignments.

## Installation

1. Apply `supabase/migrations/20261212220536_max_ai_connection_adapter.sql` to the
   StayOps source project. It preserves existing keys and receipts when rerun.
   Deploy this UI after installing and verifying the source adapter.
2. Set `MAX_STAYOPS_PROJECT_REF`, `MAX_STAYOPS_PUBLISHABLE_KEY` and
   `MAX_STAYOPS_OWNER_ID` in Max's server environment to this source project,
   its publishable API key and the authenticated source owner's UUID.
3. Configure Max's existing `MAX_BUSINESS_TOKEN_KEY` encryption secret, then
   redeploy Max. It is a server-only, base64-encoded 32-byte key.
4. Pair through the owner UI above. No service-role key or owner password is
   supplied to Max.

Key generation calls `max_stayops_pair` through the owner's authenticated
StayOps client. The database stores a hash of the returned scoped key. Max
encrypts its copy. If the setup message says Max AI connections are not enabled,
finish the source migration and server configuration before trying again.
