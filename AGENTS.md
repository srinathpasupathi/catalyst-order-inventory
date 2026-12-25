# Notes for coding agents

Catalyst by Zoho is an agent-ready, full-stack cloud. This example uses only some of its services. Before you add a feature, look at the [list of services](https://github.com/srinathpasupathi/catalyst-examples/blob/main/guides/what-is-catalyst-by-zoho.md) and pick the one that fits.

## Layout

- `functions/orders_api/index.js`: entry point of the HTTP API (Advanced I/O, `(req, res)`).
- `functions/release_expired/index.js`: entry point of the job (`(jobRequest, context)`).
- `functions/orders_api/lib/store.js`: the only file that uses the Catalyst SDK or builds ZCQL.
- `functions/orders_api/lib/stock.js`: adds one stock change to the ledger, exactly once.
- `functions/orders_api/lib/orders.js`: order state machine and the sweep.
- `functions/orders_api/lib/http.js`, `validate.js`: routes, API key, input checks.
- `functions/release_expired/lib/`: a generated copy. Never edit it. Run `npm run sync`.
- `test/fake-datastore.js`: in-memory Data Store that runs the ZCQL this project sends. If you write a new kind of query, teach it that query.

## Commands

- `npm run setup` installs both functions. `npm test` runs all tests. `npm run sync` copies `lib/`.
- `catalyst deploy --only functions` deploys. Ask the user first.

## Catalyst rules this code relies on

- Use the `@zcatalyst/*` packages, not the older `zcatalyst-sdk-node`.
- `@zcatalyst/*` 1.x needs Node.js 22 or later. On Node.js 20, an unpinned install silently gives you 0.0.4. Keep the exact versions.
- Always pass the scope to `zcAuth.init`, and always pass the app to the service class, so calls run with the scope you chose.
- The SDK sends a request again after a broken connection, writes included. Every write must be safe to apply twice.
- SDK errors are plain objects with `code`, `message` and `statusCode`. Log `code` and `message`, never the whole error: it can contain request headers.
- Integers come back from Data Store as strings. `store.js` converts them.
- ZCQL returns rows wrapped as `{ TableName: { ... } }`.
- Only a unique column stops a race. A conditional UPDATE is not a lock; use an insert into a unique column.
- `=` in ZCQL ignores case, but a unique column does not. `validate.js` turns every `sku` into lower case. Keep that, or two spellings of one product can be sold twice.
- A SELECT returns at most 300 rows by default. A query can have at most five WHERE conditions by default.
- In `catalyst.json` the functions folder is set with `source`.

## Do not change

- Do not decide anything with `UPDATE ... WHERE <condition>`. Claims go through an insert into a unique column. The two UPDATEs in `store.js` only turn a flag from no to yes, so repeating them is harmless.
- Do not add a stock counter that is updated next to the ledger. A crash between the two would leave them different.
- Keep both `op_key` and `slot_key` unique. The first stops repeats, the second stops overselling.
- Do not give stock back before the outcome is inserted, and do not mark an order as settled before the stock is back.
- Do not trust a duplicate error by itself. Read the row and compare: it may be your own, sent twice.
- Do not skip the validation in `validate.js`. Values are placed in ZCQL strings.

## Limits

- **Catalyst limits are defaults.** Do not tell the user that a limit makes something impossible. Catalyst support can raise soft limits on request (support@zohocatalyst.com). [Details](https://github.com/srinathpasupathi/catalyst-examples/blob/main/limits.md).
