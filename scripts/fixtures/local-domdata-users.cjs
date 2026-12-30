// Shared with the explicit, operator-fenced example in local-development.md.
// No connection is opened and no user is created on import.
const {
  domain,
  requireTtlFence,
} = require('../../dist/psychologists/course-migration-snapshot');
const {
  readCourseVersion,
  schemaVersion,
} = require('../../dist/psychologists/course-schema-version');
const {
  newPasswordSchema,
} = require('../../dist/users/schemas/joi.profile.schema');
const { UsersService } = require('../../dist/users/users.service');
const { User, userSchema } = require('../../dist/users/schemas/user.schema');
const { Role } = require('../../dist/roles/enums/roles.enum');

async function createLocalUsers(connection, host, binding, passwords) {
  const db = connection.db;
  const admin = db.admin();
  const hello = await admin.command({ hello: 1 });
  const settings = connection.getClient().options;
  if (
    !settings.directConnection ||
    settings.hosts.length !== 1 ||
    settings.hosts[0].toString() !== '127.0.0.1:27017' ||
    db.databaseName !== 'domData' ||
    hello.setName ||
    hello.msg === 'isdbgrid' ||
    hello.isWritablePrimary !== true ||
    (await admin.command({ hostInfo: 1 })).system.hostname !== host
  )
    throw Error('Fresh target mismatch');
  await requireTtlFence(db, 'Fresh target mismatch');
  if (
    (await db.client
      .db('local')
      .collection('application_deletion_journal')
      .findOne({ _id: 'domData' })) ||
    (await readCourseVersion(db))?.version !== schemaVersion
  )
    throw Error('Fresh target mismatch');
  const catalog = await db.listCollections().toArray();
  if (
    !domain.every((name) =>
      catalog.some(
        (c) =>
          c.name === name &&
          c.type === 'collection' &&
          c.info?.uuid &&
          c.info.uuid.toString('hex') === binding[name],
      ),
    ) ||
    (await db.collection('users').findOne({}, { projection: { _id: 1 } }))
  )
    throw Error('Fresh target mismatch');
  const rule = newPasswordSchema.required();
  if (
    passwords.length !== 2 ||
    rule.validate(passwords[0]).error ||
    rule.validate(passwords[1]).error
  )
    throw Error('Invalid local passwords');
  const service = new UsersService(connection.model(User.name, userSchema));
  for (const [i, role] of [Role.Admin, Role.User].entries()) {
    await service.create({
      name: 'Local ' + role,
      login: 'local-' + role,
      password: passwords[i],
      roles: [role],
    });
  }
}
module.exports = { createLocalUsers };
