// Tiny demo hub using fictional data only.
const http = require('node:http');
const merchants = require('../examples/sample-merchants.json');
const { classifyMerchant } = require('../src/classifier');
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(merchants.map((m) => ({ ...m, ...classifyMerchant(m) })), null, 2));
});
server.listen(3336, () => console.log('Demo hub listening on port 3336'));
