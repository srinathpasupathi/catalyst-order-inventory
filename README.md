# Order and inventory API on Catalyst by Zoho

An order API for a small shop that never sells more stock than it has, built with functions and Data Store on [Catalyst by Zoho](https://catalyst.zoho.com/).

I work on Catalyst at Zoho. This is my own example, not an official Zoho product.

**About Catalyst by Zoho:** it is an [agent-ready, full-stack cloud](https://catalyst.zoho.com/). One project brings front-end hosting, functions, app hosting, databases, file storage, sign-in, jobs, events and AI services. Coding agents can work with it through [agent skills](https://catalyst.zoho.com/catalyst-agent-skills.html), an [MCP server](https://docs.catalyst.zoho.com/en/ai-toolkit/catalyst-mcp-server/overview/) and a [CLI mode without prompts](https://docs.catalyst.zoho.com/en/ai-toolkit/ni-cli/motivation/).

It reserves stock when an order is placed, holds it for 15 minutes, and gives it back if the order is cancelled or never confirmed.
Data Store has no transactions, so most of the code is about two questions: what if two buyers want the last one, and what if the process dies between two writes?

## What is in it

| Part | Catalyst service | Job |
|---|---|---|
| `functions/orders_api` | Advanced I/O function, Node.js 24 | The HTTP API |
| `functions/release_expired` | Job function, Node.js 24 | Releases expired orders and finishes interrupted ones |
| A cron | Job Scheduling | Submits that job every few minutes |
| `Products`, `Orders`, `OrderOutcomes`, `StockLedger` | Data Store | Products, orders, how each order ended, and one row per stock change |

An order moves like this:

```text
PENDING -> RESERVED -> CONFIRMED
   |          |-----> CANCELLED
   |          `-----> EXPIRED
   |----> REJECTED   (not enough stock)
   |----> CANCELLED
   `----> EXPIRED
```

## How it avoids overselling

1. **Stock is a ledger.** Every change is one row in `StockLedger`. It takes the next number for its SKU and says how much is left:

   | `slot_key` (unique) | `op_key` (unique) | `delta` | `available_after` |
   |---|---|---|---|
   | `mug:1` | `restock:...` | 5 | 5 |
   | `mug:2` | `<order A>:reserve:0` | -2 | 3 |
   | `mug:3` | `<order B>:reserve:0` | -1 | 2 |

   If two buyers both read row 3, both try to insert `mug:4`. The unique column lets one through. The other reads again and sees the new stock.

2. **A change cannot count twice.** `op_key` is unique too, so an order line is entered once, however often the request is repeated. The JavaScript SDK sends a request again after a broken connection, and that includes writes.

3. **An order ends once.** `CONFIRMED`, `CANCELLED`, `EXPIRED` and `REJECTED` are rows in `OrderOutcomes`, where `order_id` is unique. If a confirm and a cancel arrive together, the first row counts.

4. **The end is recorded before the stock goes back.** If the process dies between the two, the order stays unsettled, and the job finishes it after the expiry time.

Why not `UPDATE ... SET available = available - 2 WHERE available >= 2`? A conditional UPDATE is not a lock; use an insert into a unique column. A plain `available - 2` that is checked afterwards has other problems. It can be applied twice when the SDK sends it again, and after a crash nobody can tell whether it happened. Here there is no separate stock figure that could drift: the last ledger row is the stock.

## Set it up

You need Node.js 22 or later, a Catalyst project, and the Catalyst CLI (`npm install -g zcatalyst-cli`, then `catalyst login`).

### 1. Create the tables

In the console, open **Data Store** and create these tables. Names are case-sensitive in this code. Set **Is Unique** when you create the column, because [it cannot be changed later](https://docs.catalyst.zoho.com/en/cloud-scale/help/data-store/columns/).

**Products**

| Column | Type | Unique |
|---|---|---|
| `sku` | Var Char (40) | Yes |
| `product_name` | Var Char (200) | |

**StockLedger**

| Column | Type | Unique |
|---|---|---|
| `op_key` | Var Char (150) | Yes |
| `slot_key` | Var Char (170) | Yes |
| `sku` | Var Char (40) | |
| `seq` | BigInt | |
| `delta` | BigInt | |
| `available_after` | BigInt | |
| `op_result` | Var Char (10) | |

**Orders**

| Column | Type | Unique |
|---|---|---|
| `idempotency_hash` | Var Char (64) | Yes |
| `order_id` | Var Char (36) | Yes |
| `request_hash` | Var Char (64) | |
| `order_lines` | Text | |
| `reserved` | Var Char (3) | |
| `settled` | Var Char (3) | |
| `expires_at` | BigInt | |

**OrderOutcomes**

| Column | Type | Unique |
|---|---|---|
| `order_id` | Var Char (36) | Yes |
| `outcome` | Var Char (10) | |

The unique columns are not optional. Without them, this code can oversell and create repeated orders.

New tables let the `App User` role read them. Only the functions need these tables, so open **Scopes & Permissions** for each one and clear every permission of `App User`.

### 2. Set the API key

```bash
cp functions/orders_api/catalyst-config.example.json functions/orders_api/catalyst-config.json
```

Replace `replace-me` with a long random value. Git ignores this file. The API refuses every request until you change it.

| Variable | Meaning |
|---|---|
| `ORDER_API_KEY` | Callers send this in the `x-api-key` header |
| `HOLD_MINUTES` | How long a reservation lasts. Default 15 |

### 3. Deploy

The project ID is in the [General settings](https://docs.catalyst.zoho.com/en/getting-started/set-up-a-catalyst-project/general-settings/) of your project, and the org ID is part of the [console URL](https://docs.catalyst.zoho.com/en/getting-started/catalyst-organizations/).

```bash
catalyst init --org YOUR_ORG_ID -p YOUR_PROJECT_ID -ni
npm run setup
npm test
catalyst deploy --only functions
```

Check afterwards that the content of `catalyst.json` is unchanged.

### 4. Schedule the job

In the console, under **Job Scheduling**:

1. [Create a job pool](https://docs.catalyst.zoho.com/en/job-scheduling/help/implementation/create-jobpool/) of type **Function**. Give it more memory than the `release_expired` function has.
2. [Create a pre-defined cron](https://docs.catalyst.zoho.com/en/job-scheduling/help/implementation/submit-job-predefined-cron/) that repeats every 5 minutes. Let it submit a job to that pool with `release_expired` as the target. It needs no parameters.

Click **Submit Job** on the cron to try it at once. The job log ends with a line like `sweep {"expired":0,"repaired":0,"failed":0,"finished":true}`.

## The API

```bash
URL=https://YOUR_PROJECT_DOMAIN/server/orders_api
KEY=your-api-key
```

Add a product, then stock. Stock starts at 0.

```bash
curl -X POST "$URL/products" -H "x-api-key: $KEY" -H "Content-Type: application/json" \
  -d '{"sku":"mug","name":"Blue mug"}'
curl -X POST "$URL/products/mug/restock" -H "x-api-key: $KEY" -H "Content-Type: application/json" \
  -H "Idempotency-Key: delivery-2026-001" -d '{"quantity":10}'
```

Place an order, then confirm or cancel it.

```bash
curl -X POST "$URL/orders" -H "x-api-key: $KEY" -H "Content-Type: application/json" \
  -H "Idempotency-Key: basket-000123" -d '{"lines":[{"sku":"mug","quantity":2}]}'
curl -X POST "$URL/orders/ORDER_ID/confirm" -H "x-api-key: $KEY"
curl -X POST "$URL/orders/ORDER_ID/cancel" -H "x-api-key: $KEY"
```

```json
{
  "order_id": "7d0c1d0e-6a0f-4a53-9a5e-0f6f0f0b1c11",
  "status": "RESERVED",
  "lines": [{ "sku": "mug", "quantity": 2 }],
  "expires_at": "2026-12-25T10:15:00.000Z"
}
```

`GET /orders/ORDER_ID` and `GET /products/SKU` read them back.

| Status | Meaning | What to do |
|---|---|---|
| 201 | New order | |
| 200 | This key was used before. Same order | |
| 400 | Bad input | Fix it |
| 401 | Missing or wrong API key | |
| 404 | No such order, product or address | |
| 409 `OUT_OF_STOCK` | Nothing was reserved | Use a new key for a new attempt |
| 409 `NOT_CONFIRMABLE`, `NOT_CANCELLABLE` | The order is already in another state | Read the order |
| 422 `KEY_REUSED` | Same key, different request | Use a new key |
| 429 | Catalyst refused the request before it reached the function | Wait a moment and send it again with the same key |
| 500, 503 | No clear answer | Send the same request again with the same key |

An order can have up to 10 different products. If one is short, the whole order is rejected and nothing stays reserved.

## Things that can catch you out

- **The API key is for your own server.** Do not put it in a web page or a mobile app. There are no customer accounts here: whoever has the key can read and change every order. The functions use admin scope after checking the key.
- **Confirm before you charge, or be ready to refund.** This example does not take payments. If you charge first, the reservation can expire before you confirm, and confirm then answers 409.
- **Use the same `Idempotency-Key` when you retry.** That is how a half-finished order gets completed instead of repeated.
- **A crashed order can hold stock until it expires.** That is up to `HOLD_MINUTES` plus one cron interval. A retry with the same key finishes it sooner.
- **A `sku` is always lower case.** `Mug` and `MUG` become `mug`. In Data Store, `sku = 'MUG'` also finds `mug`, but a unique column takes both, so two spellings of one product would break the ledger. If you write to these tables yourself, use lower case too.
- **Change stock only through the API.** Do not edit or delete rows in `StockLedger`. The last row for a SKU is its stock, and the older rows show what each order has already done.
- **The ledger grows.** Each order line adds one row, or two if the stock goes back. This example never cleans them up.
- **One very popular product is slow.** Only one order at a time can take the next number for a SKU. The others try again, and after 12 rounds the API answers 503.
- **Use Node.js 22 or later on your own machine too.** On Node.js 20, `npm install @zcatalyst/auth` without a version installed 0.0.4 instead of 1.0.1, with no error. The versions here are pinned for that reason.
- **`lib/` exists twice.** Each function is deployed from its own folder. Edit `functions/orders_api/lib`, then run `npm run sync`.
- **By default, an Advanced I/O function has [30 seconds](https://docs.catalyst.zoho.com/en/serverless/help/functions/advanced-io/) and a job function has [15 minutes](https://docs.catalyst.zoho.com/en/serverless/help/functions/job-functions/).** The job stops a minute early and leaves the rest for the next run.

## What this relies on

Everything here depends on one rule: a unique column refuses a second row with the same value. That is [documented](https://docs.catalyst.zoho.com/en/cloud-scale/help/data-store/columns/).

A conditional UPDATE is not a lock, so this app never decides anything with one.

Measured on 25 December 2026 in the Development environment, with the `StockLedger` table above: of 20 overlapping inserts with the same `slot_key`, the same `op_key`, or both, exactly 1 was stored, in each of 3 runs. This is an observation, not a guarantee. See [RESULTS.md](RESULTS.md).

## When not to use this

- You need customer logins, payments, refunds, shipping or taxes. A shop platform has those.
- You sell one item to thousands of people in the same minute.
- You already have a database with transactions. Then a single transaction is simpler than all of this.

## Status

Run live on 25 December 2026 in the Development environment, with made-up products:

- 20 buyers at once for 5 items, inside one function and over HTTP: 5 reserved in every run, and the stored ledger rows added up;
- the same order sent 20 times at once: one order;
- confirm, cancel and expiry of the same orders at the same time: one outcome each;
- the job, on a schedule and on demand, including four half-finished orders;
- the `curl` commands above, bad input, and a missing or wrong key.

[RESULTS.md](RESULTS.md) has the numbers. **Not tested live:** a process that is really killed, a connection that breaks during a write, orders with several products, a sweep that runs out of time, and the console steps for the job pool and the cron.

Also tested locally with 40 automated tests on Node.js 24.

The tests run the real queries against an in-memory stand-in for Data Store. They cover:

- 20 buyers at once for 5 items, and retries, confirm, cancel and expiry, with their calls mixed in many different orders;
- a process that dies before or after every single call;
- every call sent twice, and every answer lost;
- buyers who spell the same `sku` in capital and small letters;
- the installed SDK against a local server, to check that it does resend an insert.

After each of these, stock on the shelf plus stock reserved or sold must equal what was there at the start.

## Limits

Limits of Catalyst itself that this repo mentions are defaults or what one test project showed, not fixed ceilings. Catalyst support can raise soft limits on request: write to support@zohocatalyst.com with your project, the limit and the number you need. See [Catalyst limits and how to raise them](https://github.com/srinathpasupathi/catalyst-examples/blob/main/limits.md).

## Related examples

- [catalyst-spreadsheet-export](https://github.com/srinathpasupathi/catalyst-spreadsheet-export): export a table to an Excel file in the background
- [catalyst-appointment-booking](https://github.com/srinathpasupathi/catalyst-appointment-booking): take bookings without double booking
- [catalyst-expense-approvals](https://github.com/srinathpasupathi/catalyst-expense-approvals): submit, approve and reject expenses with an audit trail
- [catalyst-feedback-board](https://github.com/srinathpasupathi/catalyst-feedback-board): collect ideas and votes from visitors

All examples, sorted by what you want to build: [catalyst-examples](https://github.com/srinathpasupathi/catalyst-examples).

## License

MIT
