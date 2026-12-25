# Test results

What happened when this app ran on a live Catalyst project. All products and orders were made up.

I work on Catalyst at Zoho. This is my own example, not an official Zoho product.

## Setup

| | |
|---|---|
| Test date | 25 December 2026 |
| Catalyst environment | Development, shared with other tests |
| Data centre | India (`.in`) |
| Functions | Advanced I/O and Job, stack `node24` |
| Tables | Created as in the README |
| `HOLD_MINUTES` | 2, so that orders expired during the test |

These are observations from one morning, not guarantees.

The races ran in two ways. Over HTTP, Catalyst refuses some simultaneous requests with 429 before they reach the function. So the same code also ran in a temporary function that started all calls together with `Promise.all`. That function is not part of this repo.

After each race, a check read the stored rows back: the ledger numbers have no gap, no balance is below zero, and stock left plus stock reserved or sold equals the stock added.

Some of the runs inside the function came before two late fixes: one spelling per `sku`, and 503 instead of 500 when Data Store is too busy. The HTTP tests and the job tests that had something to do ran with both fixes.

## Twenty buyers, five items

| Test | Runs | Reserved | Out of stock | Refused with 429 | Stock check |
|---|---|---|---|---|---|
| 20 buyers inside one function | 7 | 5 every time | 15 every time | 0 | Correct every time |
| 40 buyers inside one function | 3 | 5 every time | 35 every time, after a retry | 8, 10 and 11 Data Store calls | Correct every time |
| 20 buyers over HTTP, half with the `sku` in capitals | 4 | 5 every time | 15 every time, after a retry | 5, 5, 4 and 5 requests | Correct every time, read after the orders had expired and the stock was back |

One HTTP run, before and after sending the refused requests again with the same keys:

```text
first:         201 RESERVED 5, 409 OUT_OF_STOCK 10, 429 from Catalyst 5
after retries: RESERVED 5, OUT_OF_STOCK 15, stock left 0
```

## Two unique columns in one table

20 inserts into `StockLedger` at the same time, 3 runs:

| Rows that share | Stored | Refused with `DUPLICATE_VALUE` |
|---|---|---|
| `slot_key` | 1 | 19 |
| `op_key` | 1 | 19 |
| Both | 1 | 19 |

## The same order sent 20 times at once

| Test | Runs | Result |
|---|---|---|
| Inside one function | 3 | 1 new order, 19 repeats with the same `order_id`, stock taken once |
| Over HTTP | 1 | 1 new order, 15 repeats with the same `order_id`, 4 refused with 429, stock taken once |

## Confirm, cancel and expiry together

| Test | Result |
|---|---|
| 9 runs inside one function. Each had 6 orders, and per order 2 confirms and 2 cancels, while 2 sweeps ran | 54 orders, one outcome each. All three outcomes occurred. Stock correct in every run |
| 10 orders over HTTP, each confirmed and cancelled within 1.5 seconds of its expiry time | 5 confirmed, 5 cancelled, none both |

## The job

| Test | Result |
|---|---|
| Schedule, every 2 minutes | Ran three times. Log lines: `"expired":0`, `"expired":21`, `"expired":4`. The last 4 were orders that nothing else had touched |
| Submitted on demand, with four half-finished orders in the tables | All four settled, stock correct |

The four half-finished orders were written so that they looked like a process had stopped at that point:

| Stopped | After the job |
|---|---|
| Before taking stock | `EXPIRED`, nothing taken |
| After taking stock, before the `reserved` flag | `EXPIRED`, stock back |
| After the `CANCELLED` row, before the stock went back | `CANCELLED`, stock back |
| After the `CONFIRMED` row, before the `settled` flag | `CONFIRMED`, stock stays sold |

## One caller

The `curl` commands from the README, with a real URL and key:

```text
{"sku":"mug","name":"Blue mug","available":0}
{"sku":"mug","name":"Blue mug","available":10}
{"order_id":"ce701aaf-b66e-4ede-bab8-7dce0b7c7544","status":"RESERVED","lines":[{"sku":"mug","quantity":2}],"expires_at":"2026-12-25T03:53:34.879Z"}
{"order_id":"ce701aaf-b66e-4ede-bab8-7dce0b7c7544","status":"CONFIRMED","lines":[{"sku":"mug","quantity":2}],"expires_at":"2026-12-25T03:53:34.879Z"}
{"error":{"code":"NOT_CANCELLABLE","message":"The order is CONFIRMED and cannot be cancelled."}}
```

| Test | Result |
|---|---|
| No key, wrong key | 401 |
| Same product again, also in capitals | 200, same product |
| Same product with another name | 409 `SKU_EXISTS` |
| Same restock again | 200, stock added once |
| Same key with another quantity, for a restock and for an order | 422 `KEY_REUSED` |
| Cancel, then cancel again | 200 both times, stock back once |
| More than there is | 409 `OUT_OF_STOCK`, stock unchanged |
| Unknown product, unknown order, malformed order id, unknown address | 404 |
| No `Idempotency-Key`, broken JSON, quantity 0, a quote in the `sku` | 400 |
| Body over 16 KB | 413 |

## Bug found by these tests

`sku = 'MUG'` in ZCQL also found the row `mug`, while the unique column accepted both spellings. Two spellings of one product would have shared their stock without sharing the protection against overselling. The API now turns every `sku` into lower case, and two tests cover it.

## Not tested live

- A process that is really killed in the middle, and a broken connection during a write. Both are only simulated in the local tests.
- The console steps for the job pool and the cron. Both were created through the API.
- Orders with several products at once, and a sweep that runs out of time.
- More than 40 buyers at once, and a ledger with many thousands of rows.
