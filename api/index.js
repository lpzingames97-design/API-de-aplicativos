'use strict';

// Entrada para hospedagem serverless (Vercel): reaproveita o mesmo servidor
// testado em src/server.js, sem duplicar código.
process.env.DATA_FILE = process.env.DATA_FILE || '/tmp/apps.json';

const { server } = require('../src/server');

module.exports = (req, res) => {
  server.emit('request', req, res);
};
