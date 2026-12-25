'use strict';
// Job function. A Job Scheduling cron submits it every few minutes.
const { createOrders } = require('./lib/orders.js');
const { connect } = require('./lib/store.js');

const STOP_BEFORE_MS = 60 * 1000;

module.exports = async (jobRequest, context) => {
  try {
    const orders = createOrders(await connect(context));
    const hasTime = () => Number(context.getRemainingExecutionTimeMs()) > STOP_BEFORE_MS;
    const totals = await orders.sweep({ hasTime });
    console.log('sweep', JSON.stringify(totals));
    // A failed job shows up in the console and can be retried. The sweep is safe to repeat.
    if (totals.failed) context.closeWithFailure();
    else context.closeWithSuccess();
  } catch (err) {
    console.error('sweep failed', err?.code || '', err?.message || '');
    context.closeWithFailure();
  }
};
