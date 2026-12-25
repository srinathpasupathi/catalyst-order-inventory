'use strict';
const { createHandler } = require('./lib/http.js');
const { connect } = require('./lib/store.js');

module.exports = createHandler({ connect });
