import { mongo } from 'mongoose';
import {
  applicationMongoInput,
  selectLocalMongo,
} from '@/mongo-runtime-options';
import { domain } from './course-migration-snapshot';
import {
  LocalCourseSchemaError,
  startupReadiness,
} from './course-schema-version';

describe('explicit local startup', () => {
  const before = process.env;
  const argv = process.argv;
  const uri = 'mongodb://127.0.0.1:27017';
  const marker = {
    version: 1,
    release: 'lab',
    evidenceSha256: 'b'.repeat(64),
    completedAt: new Date(),
  };
  const catalog = domain.map((name) => ({ name, type: 'collection' }));
  const command = jest.fn();
  const findOne = jest.fn();
  const toArray = jest.fn();
  const db = {
    command,
    collection: () => ({ findOne }),
    listCollections: () => ({ toArray, hasNext: async () => false }),
  };
  beforeEach(() => {
    process.env = {
      NODE_ENV: 'dev',
      MONGO_URL: uri,
      MONGO_DBNAME: 'domData',
      MONGO_INITDB_ROOT_USERNAME: 'synthetic',
      MONGO_INITDB_ROOT_PASSWORD: '  meaningful  ',
    };
    process.argv = ['node', 'main', '--course-local-development'];
    jest
      .spyOn(mongo.MongoClient.prototype, 'connect')
      .mockImplementation(async function () {
        return this;
      });
    jest.spyOn(mongo.MongoClient.prototype, 'db').mockReturnValue(db as never);
    jest
      .spyOn(mongo.MongoClient.prototype, 'close')
      .mockResolvedValue(undefined);
    command.mockResolvedValue({ isWritablePrimary: true });
    findOne.mockResolvedValue(marker);
    toArray.mockResolvedValue(catalog);
  });
  afterEach(() => {
    selectLocalMongo();
    process.env = before;
    process.argv = argv;
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it.each(['dom_course_dev', 'dom_course_dev_' + 'a'.repeat(24)])(
    'still accepts the empty synthetic %s without credentials',
    async (name) => {
      process.env.MONGO_DBNAME = name;
      delete process.env.MONGO_INITDB_ROOT_USERNAME;
      delete process.env.MONGO_INITDB_ROOT_PASSWORD;
      await startupReadiness(true);
      expect(mongo.MongoClient.prototype.db).toHaveBeenCalledWith(name);
      expect(findOne).not.toHaveBeenCalled();
      expect(applicationMongoInput().options.directConnection).toBeUndefined();
    },
  );

  it.each([
    uri,
    uri + '/',
    'mongodb://localhost:27017',
    'mongodb://localhost:27017/',
  ])(
    'pins %s and copies the selected options until a new selection',
    async (input) => {
      process.env.MONGO_URL = input;
      await startupReadiness(true);
      const client = jest.mocked(mongo.MongoClient.prototype.connect).mock
        .contexts[0] as mongo.MongoClient;
      expect(client.options.hosts.map(String)).toEqual(['127.0.0.1:27017']);
      expect(client.options).toMatchObject({
        credentials: {
          username: 'synthetic',
          password: '  meaningful  ',
          source: 'admin',
        },
        directConnection: true,
        serverSelectionTimeoutMS: 5000,
        socketTimeoutMS: 5000,
        connectTimeoutMS: 5000,
        retryReads: false,
      });
      expect(mongo.MongoClient.prototype.db).toHaveBeenNthCalledWith(
        1,
        'admin',
      );
      expect(mongo.MongoClient.prototype.db).toHaveBeenNthCalledWith(
        2,
        'domData',
      );
      expect(command).toHaveBeenCalledWith({ hello: 1 });
      expect(findOne).toHaveBeenCalledWith({ _id: 'therapy-course-identity' });
      expect(mongo.MongoClient.prototype.close).toHaveBeenCalledTimes(1);
      const selected = applicationMongoInput();
      expect(selected.uri).toBe(uri);
      expect(selected.options).toMatchObject({
        dbName: 'domData',
        authSource: 'admin',
        directConnection: true,
        pass: '  meaningful  ',
        user: 'synthetic',
        serverSelectionTimeoutMS: 5000,
      });
      selected.options.user = 'changed';
      process.env.MONGO_URL = 'mongodb://forbidden.invalid:27017';
      process.env.MONGO_INITDB_ROOT_PASSWORD = 'changed';
      expect(applicationMongoInput().options.user).toBe('synthetic');
      expect(applicationMongoInput().options.pass).toBe('  meaningful  ');
      expect(applicationMongoInput().uri).toBe(uri);
      await expect(startupReadiness()).rejects.toThrow('LOCAL_TARGET');
      expect(applicationMongoInput().uri).toBe(process.env.MONGO_URL);
      expect(applicationMongoInput().options.directConnection).toBeUndefined();
      expect(mongo.MongoClient.prototype.connect).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    uri + '\n',
    uri + ' ',
    uri + '//',
    uri + '?replicaSet=x',
    uri + '#frag',
    uri + '/domData',
    uri + ',127.0.0.2:27017',
    'mongodb://[::1]:27017',
    'mongodb://127.1:27017',
    'mongodb://localhost',
    'mongodb://localhost.:27017',
    'mongodb://LOCALHOST:27017',
    'mongodb://127.0.0.%31:27017',
    'mongodb+srv://localhost',
    'mongodb://localhost:27018',
    'mongodb://x:y@localhost:27017',
    'mongodb://localhost:27017/?authSource=admin',
  ])('refuses before connect: %j', async (input) => {
    process.env.MONGO_URL = input;
    await expect(startupReadiness(true)).rejects.toThrow('LOCAL_TARGET');
    expect(mongo.MongoClient.prototype.connect).not.toHaveBeenCalled();
  });

  it.each([
    { setName: 'set', isWritablePrimary: true },
    { msg: 'isdbgrid', isWritablePrimary: true },
    { isWritablePrimary: false },
    {},
  ])('refuses unsafe hello %j before reading the marker', async (result) => {
    command.mockResolvedValue(result);
    await expect(startupReadiness()).rejects.toThrow('LOCAL_TARGET');
    expect(findOne).not.toHaveBeenCalled();
    expect(mongo.MongoClient.prototype.close).toHaveBeenCalledTimes(1);
  });

  it.each(['MONGO_INITDB_ROOT_USERNAME', 'MONGO_INITDB_ROOT_PASSWORD'])(
    'refuses absent, empty and whitespace-only %s before connecting',
    async (key) => {
      delete process.env[key];
      await expect(startupReadiness()).rejects.toThrow('LOCAL_TARGET');
      for (const value of ['', ' \t ']) {
        process.env[key] = value;
        await expect(startupReadiness()).rejects.toThrow('LOCAL_TARGET');
      }
      expect(mongo.MongoClient.prototype.connect).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['MISSING', null, catalog],
    ['INVALID', { ...marker, version: '1' }, catalog],
    ['UNSUPPORTED', { ...marker, version: 2 }, catalog],
    ['INCOMPLETE', marker, catalog.slice(1)],
    [
      'INCOMPLETE',
      marker,
      [{ ...catalog[0], type: 'view' }, ...catalog.slice(1)],
    ],
  ] as const)(
    'wraps COURSE_SCHEMA_%s before Nest (case %#)',
    async (reason, record, collections) => {
      findOne.mockResolvedValue(record);
      toArray.mockResolvedValue(collections);
      const result = startupReadiness(true);
      await expect(result).rejects.toBeInstanceOf(LocalCourseSchemaError);
      await expect(result).rejects.toMatchObject({
        message: 'COURSE_SCHEMA_' + reason,
      });
      expect(mongo.MongoClient.prototype.close).toHaveBeenCalledTimes(1);
      expect(applicationMongoInput().options.directConnection).toBeUndefined();
    },
  );

  it('rejects conflicting flags when required fields are present', async () => {
    process.argv.push('--course-production');
    await expect(startupReadiness()).rejects.toThrow('COURSE_LAUNCH_MODE');
    expect(mongo.MongoClient.prototype.connect).not.toHaveBeenCalled();
  });

  it('clears the selection and reports a missing database before checking flags', async () => {
    await startupReadiness(true);
    delete process.env.MONGO_DBNAME;
    process.argv.push('--course-production');
    await expect(startupReadiness()).rejects.toThrow('COURSE_SCHEMA_DATABASE');
    expect(applicationMongoInput().options.dbName).toBeUndefined();
  });
  it('does not choose legacy or reuse readiness after a successful launch', async () => {
    await startupReadiness(true);
    findOne.mockResolvedValue(null);
    await expect(startupReadiness(true)).rejects.toBeInstanceOf(
      LocalCourseSchemaError,
    );
    expect(mongo.MongoClient.prototype.close).toHaveBeenCalledTimes(2);
    expect(applicationMongoInput().options.directConnection).toBeUndefined();
  });
  it('closes on failure without publishing a verified target', async () => {
    toArray.mockRejectedValue(new Error('failed catalog'));
    await expect(startupReadiness()).rejects.toThrow('failed catalog');
    expect(mongo.MongoClient.prototype.close).toHaveBeenCalledTimes(1);
    expect(applicationMongoInput().options.directConnection).toBeUndefined();
  });
});
