// Observe the compiled CLI's own sockets before its public error sanitization.
// Keep credentials, URIs, certificate bytes and driver messages out of the trace.
const fs = require('node:fs');
const tls = require('node:tls');
const { createRequire } = require('node:module');
const record = (event) =>
  fs.appendFileSync(
    process.env.COURSE_TEST_TLS_TRACE,
    JSON.stringify(event) + '\n',
  );
const tlsConnect = tls.connect;
tls.connect = function (...args) {
  const socket = tlsConnect.apply(this, args);
  record({ event: 'attempt' });
  socket.once('secureConnect', () =>
    record({ event: 'handshake', authorized: socket.authorized }),
  );
  socket.once('error', (error) =>
    record({ event: 'socket-error', code: error.code }),
  );
  return socket;
};
const { mongo } = createRequire(process.argv[1])('mongoose');
const connect = mongo.MongoClient.prototype.connect;
mongo.MongoClient.prototype.connect = async function (...args) {
  try {
    return await connect.apply(this, args);
  } catch (e) {
    record({
      event: 'driver-error',
      name: e.name,
      code: e.code,
      selectionTimeout: /^Server selection timed out after \d+ ms$/.test(
        e.message,
      ),
    });
    throw e;
  }
};
