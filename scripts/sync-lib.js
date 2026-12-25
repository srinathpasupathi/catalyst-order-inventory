'use strict';
// Each Catalyst function is deployed from its own folder, so the job needs its own copy of lib/.
// Edit functions/orders_api/lib, then run `npm run sync`. A test fails if the copies differ.
const fs = require('node:fs');
const path = require('node:path');

const from = path.join(__dirname, '../functions/orders_api/lib');
const to = path.join(__dirname, '../functions/release_expired/lib');
fs.rmSync(to, { recursive: true, force: true });
fs.cpSync(from, to, { recursive: true });
console.log('Copied orders_api/lib to release_expired/lib');
