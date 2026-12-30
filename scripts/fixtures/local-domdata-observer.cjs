// Preload only in the application child, never npm, the watcher or the test driver.
if (/[/\\]dist[/\\]main(?:\.js)?$/.test(process.argv[1])) {
  const fs = require('node:fs');
  const net = require('node:net');
  const dns = require('node:dns');
  const Module = require('node:module');
  const { mongo } = require('mongoose');
  const env = process.env;
  const record = (event) =>
    fs.appendFileSync(
      env.HOME + '/trace',
      JSON.stringify([process.pid, event]) + '\n',
    );
  record('start:' + process.ppid);
  if (require('node:inspector').url()) record('debug');
  process.on('exit', (code) => record('exit:' + code));
  let nest = false;
  const load = Module._load;
  Module._load = function (name, ...args) {
    if (!nest && /(^|\/)app\.module(?:\.js)?$/.test(name)) {
      nest = true;
      record('nest');
    }
    return load.call(this, name, ...args);
  };
  const listen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (...args) {
    record('listen:' + String(args[0]?.port ?? args[0]));
    return listen.apply(this, args);
  };
  const lookup = dns.lookup;
  dns.lookup = function (host, ...args) {
    if (!net.isIP(host)) record('dns');
    return lookup.call(this, host, ...args);
  };
  const open = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const options = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (options?.port || typeof options === 'number') record('socket');
    return open.apply(this, args);
  };
  const clients = new WeakSet();
  const connect = mongo.MongoClient.prototype.connect;
  const close = mongo.MongoClient.prototype.close;
  mongo.MongoClient.prototype.connect = function (...args) {
    const phase = nest ? 'nest' : 'pre';
    const { hosts, credentials, directConnection } = this.options;
    const matches =
      hosts.length === 1 &&
      hosts[0].toString() === '127.0.0.1:27017' &&
      directConnection &&
      credentials?.source === 'admin' &&
      credentials.username === env.MONGO_INITDB_ROOT_USERNAME &&
      credentials.password === env.MONGO_INITDB_ROOT_PASSWORD;
    record(phase + ':connect:' + matches);
    // Mongoose selects dbName after connecting, via MongoClient.db(name).
    const db = this.db;
    this.db = function (name, ...rest) {
      const selected = db.call(this, name, ...rest);
      if (selected.databaseName === 'domData') {
        record(phase + ':domData');
        this.db = db;
      }
      return selected;
    };
    if (!nest && !clients.has(this)) {
      clients.add(this);
      this.monitorCommands = true;
      this.on('commandStarted', ({ commandName, command, databaseName }) => {
        if (
          commandName === 'find' &&
          (databaseName !== 'domData' ||
            command.find !== 'schemaMigrations' ||
            command.filter?._id !== 'therapy-course-identity')
        )
          record('forbidden-read');
        if (
          commandName === 'listCollections' &&
          (databaseName !== 'domData' || !command.nameOnly)
        )
          record('forbidden-read');
        record('cmd:' + commandName);
      });
    }
    return connect.apply(this, args);
  };
  mongo.MongoClient.prototype.close = async function (...args) {
    const result = await close.apply(this, args);
    if (clients.has(this)) record('closed');
    return result;
  };
}
