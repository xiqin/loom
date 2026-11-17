const { createServer } = require('node:http');

const state = { exports: 0, interrupts: 0, prompts: 0 };
const authorization = `Basic ${Buffer.from(`opencode:${process.env.OPENCODE_PASSWORD}`).toString('base64')}`;
const server = createServer((request, response) => {
  if (request.headers.authorization !== authorization) {
    response.writeHead(401).end();
    return;
  }
  if (request.url === '/api/info') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ version: '2.1.1', peer: state }));
  } else if (request.url === '/peer/exit') {
    response.end();
    setImmediate(() => process.exit(0));
  } else if (
    /^\/api\/experimental\/session\/ses_[A-Za-z0-9]+\/export\?sanitize=true$/.test(request.url)
  ) {
    state.exports++;
    response.writeHead(200, { 'content-type': 'application/json' });
    if (process.env.LOOM_COLLECTION_PEER === 'slow') response.write('{"data":');
    else
      response.end(
        JSON.stringify({
          data: { info: { id: request.url.split('/')[4] }, messages: [] },
        })
      );
  } else if (request.method === 'POST' && request.url.endsWith('/interrupt?resume=false')) {
    state.interrupts++;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ interrupted: false }));
  } else {
    if (request.method === 'POST' && request.url.includes('/prompt')) state.prompts++;
    response.writeHead(404).end();
  }
});
server.listen(0, '127.0.0.1', () => {
  console.log(`http://127.0.0.1:${server.address().port}`);
});
