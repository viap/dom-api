import { Test } from '@nestjs/testing';
import mongoose, { Connection } from 'mongoose';
import {
  openRegistrationConnection,
  RegistrationConnection,
  registrationTransport,
} from './registration-connection';

describe('registration readiness before HTTP', () => {
  afterEach(() => jest.restoreAllMocks());

  function connection(failure: string) {
    function check(name: string) {
      return name === failure ? Promise.reject(Error(name)) : Promise.resolve();
    }
    return {
      asPromise: () => check('connect'),
      close: jest.fn().mockResolvedValue(undefined),
      model: (name: string) => ({ init: () => check(name) }),
      db: {
        databaseName: 'domData',
        command: () => check('ping'),
        collection: (name: string) => ({
          listIndexes: () => ({
            toArray: async () => {
              const field =
                name === 'applications'
                  ? 'intakePending'
                  : 'registrationOperation';
              return name === failure
                ? []
                : [
                    {
                      key: { [field + '.startedAt']: 1 },
                      partialFilterExpression: { [field]: { $exists: true } },
                    },
                  ];
            },
          }),
        }),
      },
    } as unknown as Connection;
  }

  it.each(['primary', 'secondary'])(
    'closes both on %s failure',
    async (side) => {
      for (const failure of ['connect', 'ping']) {
        const primary = connection(side === 'primary' ? failure : '');
        const secondary = connection(side === 'secondary' ? failure : '');
        const create = jest
          .spyOn(mongoose, 'createConnection')
          .mockReturnValue(secondary);
        const input = {
          uri: 'mongodb://127.0.0.1:27017',
          options: {
            dbName: 'domData',
            directConnection: true,
            authSource: 'admin',
          },
        };
        await expect(
          openRegistrationConnection(primary, input),
        ).rejects.toThrow(failure);
        expect(create).toHaveBeenCalledWith(input.uri, {
          ...input.options,
          ...registrationTransport,
        });
        expect(primary.close).toHaveBeenCalledWith(true);
        expect(secondary.close).toHaveBeenCalledWith(true);
        create.mockRestore();
      }
    },
  );

  it.each(['Application', 'DomainEvent', 'applications', 'events'])(
    'refuses HTTP on failed %s readiness',
    async (failure) => {
      const store = new RegistrationConnection(
        connection(''),
        connection(failure),
      );
      const moduleRef = await Test.createTestingModule({
        providers: [{ provide: RegistrationConnection, useValue: store }],
      }).compile();
      const app = moduleRef.createNestApplication();
      try {
        await expect(app.listen(0, '127.0.0.1')).rejects.toThrow(
          failure[0] === failure[0].toLowerCase()
            ? 'Registration recovery index'
            : failure,
        );
        expect(app.getHttpServer().listening).toBe(false);
      } finally {
        await app.close();
      }
    },
  );

  it('main waits for readiness before evaluating AppModule and starting Nest', async () => {
    await jest.isolateModulesAsync(async () => {
      const order: string[] = [];
      const schema = await import('@/psychologists/course-schema-version');
      const { NestFactory } = await import('@nestjs/core');
      const readiness = jest
        .spyOn(schema, 'startupReadiness')
        .mockImplementation(async () => {
          await new Promise<void>((resolve) => setImmediate(resolve));
          order.push('ready');
          return undefined;
        });
      jest.doMock('node:fs', () => ({
        ...jest.requireActual('node:fs'),
        existsSync: () => false,
      }));
      jest.doMock('@/app.module', () => {
        order.push('module');
        return { AppModule: class AppModule {} };
      });
      const listen = jest.fn().mockResolvedValue(undefined);
      jest.spyOn(NestFactory, 'create').mockImplementation(async () => {
        order.push('create');
        return {
          enableShutdownHooks: jest.fn(),
          getHttpAdapter: () => ({ getInstance: () => ({ set: jest.fn() }) }),
          enableCors: jest.fn(),
          use: jest.fn(),
          listen,
        } as unknown as Awaited<ReturnType<typeof NestFactory.create>>;
      });
      if (process.send) jest.spyOn(process, 'send').mockReturnValue(true);
      try {
        await import('@/main');
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(readiness).toHaveBeenCalledWith(true);
        expect(order).toEqual(['ready', 'module', 'create']);
        expect(listen).toHaveBeenCalledTimes(1);
      } finally {
        jest.dontMock('@/app.module');
        jest.dontMock('node:fs');
      }
    });
  });

  const pinned = {
    uri: 'mongodb://127.0.0.1:27017',
    options: {
      dbName: 'domData',
      user: 'synthetic',
      pass: '  local only  ',
      authSource: 'admin',
      directConnection: true,
      serverSelectionTimeoutMS: 5000,
    },
  };
  it.each([
    ['the verified local selection over different env settings', pinned],
    ['the environment on direct import without bootstrap', undefined],
  ] as const)('AppModule uses %s', async (_, selection) => {
    const before = process.env;
    process.env = {
      NODE_ENV: 'test',
      MONGO_URL: 'mongodb://127.0.0.1:27028',
      MONGO_DBNAME: 'standalone_test',
    };
    try {
      await jest.isolateModulesAsync(async () => {
        const { selectLocalMongo } = await import('@/mongo-runtime-options');
        const { MongoConnectionsModule } = await import(
          './registration-connection'
        );
        const { ConfigModule } = await import('@nestjs/config');
        jest
          .spyOn(ConfigModule, 'forRoot')
          .mockResolvedValue({ module: ConfigModule });
        const root = jest.spyOn(MongoConnectionsModule, 'forRoot');
        try {
          if (selection) selectLocalMongo(selection);
          await import('@/app.module');
          expect(root).toHaveBeenCalledTimes(1);
          expect(root).toHaveBeenCalledWith(
            selection ?? {
              uri: process.env.MONGO_URL,
              options: {
                dbName: 'standalone_test',
                user: undefined,
                pass: undefined,
                serverSelectionTimeoutMS: 5000,
              },
            },
          );
        } finally {
          selectLocalMongo();
        }
      });
    } finally {
      process.env = before;
    }
  });
});
