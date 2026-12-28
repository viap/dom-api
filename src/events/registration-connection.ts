import {
  DynamicModule,
  Global,
  Module,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { getConnectionToken, MongooseModule } from '@nestjs/mongoose';
import { Connection, ConnectOptions, createConnection, Model } from 'mongoose';
import {
  Application,
  ApplicationDocument,
  applicationSchema,
} from '@/applications/schemas/application.schema';
import {
  DomainEvent,
  DomainEventDocument,
  domainEventSchema,
} from '@/events/schemas/domain-event.schema';

export interface MongoConnectionInput {
  uri: string;
  options: ConnectOptions;
}
export function mongoConnectionInput(
  uri: string,
  options: ConnectOptions,
): MongoConnectionInput {
  return { uri, options: { ...options } };
}
export const registrationTransport = {
  socketTimeoutMS: 5000,
  connectTimeoutMS: 5000,
  serverSelectionTimeoutMS: 5000,
  waitQueueTimeoutMS: 5000,
  retryWrites: false,
  retryReads: false,
  autoIndex: false,
  autoCreate: false,
  bufferCommands: false,
};
export class RegistrationConnection
  implements OnModuleInit, OnApplicationShutdown
{
  readonly events: Model<DomainEventDocument>;
  readonly applications: Model<ApplicationDocument>;
  private ready?: Promise<void>;
  constructor(
    readonly connection: Connection,
    private readonly primary: Connection,
  ) {
    this.events = connection.model<DomainEventDocument>(
      DomainEvent.name,
      domainEventSchema,
    );
    this.applications = connection.model<ApplicationDocument>(
      Application.name,
      applicationSchema,
    );
  }
  // Nest completes every module's initialization before starting any of the
  // bootstrap workers, regardless of the providers' registration order.
  onModuleInit() {
    return this.assertReady();
  }
  assertReady() {
    return (this.ready ??= (async () => {
      await Promise.all([
        this.primary.model(Application.name, applicationSchema).init(),
        this.primary.model(DomainEvent.name, domainEventSchema).init(),
      ]);
      for (const [collection, field] of [
        ['applications', 'intakePending'],
        ['events', 'registrationOperation'],
      ]) {
        const indexes = await this.primary.db
          .collection(collection)
          .listIndexes()
          .toArray();
        if (
          !indexes.some(
            (index) =>
              index.key?.[field + '.startedAt'] === 1 &&
              index.partialFilterExpression?.[field]?.$exists === true,
          )
        )
          throw new Error('Registration recovery index is not ready');
      }
    })());
  }
  async onApplicationShutdown() {
    await this.connection.close();
  }
}
export async function openRegistrationConnection(
  primary: Connection,
  input: MongoConnectionInput,
) {
  const secondary = createConnection(input.uri, {
    ...input.options,
    ...registrationTransport,
  });
  try {
    await Promise.all([primary.asPromise(), secondary.asPromise()]);
    if (primary.db.databaseName !== secondary.db.databaseName)
      throw new Error('Registration database mismatch');
    await Promise.all([
      primary.db.command({ ping: 1 }),
      secondary.db.command({ ping: 1 }),
    ]);
    return new RegistrationConnection(secondary, primary);
  } catch (error) {
    await Promise.allSettled([secondary.close(true), primary.close(true)]);
    throw error;
  }
}
@Global()
@Module({})
export class MongoConnectionsModule {
  static forRoot(input: MongoConnectionInput): DynamicModule {
    return {
      module: MongoConnectionsModule,
      imports: [MongooseModule.forRoot(input.uri, input.options)],
      providers: [
        {
          provide: RegistrationConnection,
          inject: [getConnectionToken()],
          useFactory: (primary: Connection) =>
            openRegistrationConnection(primary, input),
        },
      ],
      exports: [RegistrationConnection, MongooseModule],
    };
  }
}
