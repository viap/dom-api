import { createConnection, Connection } from 'mongoose';
import { randomUUID } from 'node:crypto';
import { inboxTestUrl } from './applications-inbox.fixture';
import {
  mongoConnectionInput,
  openRegistrationConnection,
  RegistrationConnection,
} from '@/events/registration-connection';
import {
  Application,
  applicationSchema,
} from '@/applications/schemas/application.schema';
import {
  DomainEvent,
  domainEventSchema,
} from '@/events/schemas/domain-event.schema';

export function databaseUrl() {
  const url = new URL(inboxTestUrl());
  url.pathname = `/inbox_events_${randomUUID().replace(/-/g, '')}_test`;
  return url.toString();
}
/** A5 alone permits a proxy endpoint; production always uses one common input. */
export async function eventConnections(url: string, secondaryUrl = url) {
  const input = mongoConnectionInput(url, {
    directConnection: true,
    monitorCommands: true,
    autoIndex: false,
    serverSelectionTimeoutMS: 5000,
  });
  const primary = createConnection(input.uri, input.options);
  let secondary: RegistrationConnection;
  try {
    secondary = await openRegistrationConnection(primary, {
      ...input,
      uri: secondaryUrl,
    });
    await assertSameStandalone(primary, secondary.connection);
    await primary.model(Application.name, applicationSchema).createIndexes();
    await primary.model(DomainEvent.name, domainEventSchema).createIndexes();
    await secondary.assertReady();
    return {
      primary,
      secondary,
      async close() {
        await secondary.connection.close();
        await primary.dropDatabase();
        await primary.close();
      },
    };
  } catch (error) {
    await Promise.allSettled([
      primary.close(true),
      secondary?.connection.close(true),
    ]);
    throw error;
  }
}
export async function assertSameStandalone(a: Connection, b: Connection) {
  const [left, right] = await Promise.all([
    a.db.command({ hello: 1 }),
    b.db.command({ hello: 1 }),
  ]);
  if (
    !left.topologyVersion?.processId ||
    !right.topologyVersion?.processId ||
    left.topologyVersion.processId.toString() !==
      right.topologyVersion.processId.toString() ||
    a.db.databaseName !== b.db.databaseName ||
    left.setName ||
    right.setName
  )
    throw new Error('A5 requires the same identified standalone and database');
}
