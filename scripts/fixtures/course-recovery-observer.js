// Loaded only in a rehearsal subprocess, using the candidate's own driver.
const fs = require('node:fs');
const { createRequire } = require('node:module');
const { mongo } = createRequire(process.argv[1])('mongoose');
const connect = mongo.MongoClient.prototype.connect;
mongo.MongoClient.prototype.connect = function (...args) {
  this.monitorCommands = true;
  this.on('commandStarted', ({ commandName }) =>
    fs.appendFileSync(process.env.COURSE_TEST_TRACE, commandName + '\n'),
  );
  return connect.apply(this, args);
};
if (process.env.COURSE_TEST_INTERRUPT) {
  const link = fs.linkSync;
  fs.linkSync = (...args) => {
    if (process.env.COURSE_TEST_INTERRUPT === 'after-link') link(...args);
    process.kill(process.pid, 'SIGKILL');
  };
}
