# The prompt

Open this folder in Claude Code, Codex or Cursor and paste this:

```text
Set up this repo in my own Catalyst project. Read README.md and AGENTS.md first.

1. Check that Node.js is 22 or later, the Catalyst CLI is installed and I'm logged in. If not, tell me what to run and wait.
2. Show me my Catalyst projects and ask which one to use. Don't pick one for me.
3. Run `catalyst init` for that project. Keep the existing catalyst.json and functions folder.
4. Create the Products, StockLedger, Orders and OrderOutcomes tables from the README, with the exact column names and types.
   The unique columns must be unique from the start. If you can't create tables, give me the steps for the console and wait.
5. Copy functions/orders_api/catalyst-config.example.json to catalyst-config.json in the same folder.
   Put a new random value in ORDER_API_KEY. Don't print it and don't commit it.
6. Run `npm run setup` and `npm test`. Stop if a test fails.
7. Show me what will be deployed and ask me. Then run `catalyst deploy --only functions`.
8. Walk me through the job pool and the cron for release_expired, every 5 minutes.
9. Test the live API with made-up products: restock 5, send 20 orders for 1 at the same time, retry
   every 429, 500 and 503 with the same Idempotency-Key, and check that exactly 5 are RESERVED. Cancel one and check that the stock comes back. Show me the results.

Don't change the logic in functions/orders_api/lib/stock.js.
```
