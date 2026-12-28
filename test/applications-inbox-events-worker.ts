import { createConnection, Types } from 'mongoose';
import {
  mongoConnectionInput,
  openRegistrationConnection,
} from '@/events/registration-connection';
import { EventRegistrationService } from '@/events/event-registration.service';

async function main() {
  const [uri, eventId, boundary] = process.argv.slice(2);
  const url = new URL(uri);
  const configured = new URL(process.env.MONGO_TEST_URL ?? 'http://invalid');
  if (
    url.protocol !== 'mongodb:' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    configured.protocol !== url.protocol ||
    configured.host !== url.host ||
    !/^\/[a-zA-Z0-9_-]+_test$/.test(configured.pathname) ||
    !/^\/inbox_events_[a-f0-9]{32}_test$/.test(url.pathname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error('Synthetic A5 database required');
  const input = mongoConnectionInput(uri, {
    monitorCommands: true,
    autoIndex: false,
    autoCreate: false,
  });
  const primary = await createConnection(input.uri, input.options).asPromise();
  const secondary = await openRegistrationConnection(primary, input);
  const e = await primary
    .collection('events')
    .findOne({ _id: new Types.ObjectId(eventId) });
  const client = secondary.connection.getClient();
  const selected = new Set<number>();
  client.on('commandStarted', (event) => {
    const c = event.command;
    if (
      (boundary === 'acquired' &&
        c.update === 'events' &&
        c.updates?.[0]?.u?.$set?.registrationOperation) ||
      (boundary === 'placeholder' && c.insert === 'applications') ||
      (boundary === 'published' && c.findAndModify === 'applications')
    )
      selected.add(event.requestId);
  });
  client.on('commandSucceeded', (event) => {
    if (selected.has(event.requestId)) process.exit(71);
  });
  await new EventRegistrationService(secondary).publish(
    {
      domainId: e.domainId,
      formType: 'event_registration',
      source: { entityType: 'event', entityId: e._id },
      payload: { eventId },
      applicant: { name: 'Synthetic interrupted applicant', contacts: [] },
      creationProtocolVersion: 1,
      initialNotification: { state: 'pending' },
    },
    eventId,
  );
  throw new Error('Expected crash boundary was not reached');
}
main().catch((error: Error) => {
  process.stderr.write(error.name + ':' + error.message);
  process.exit(1);
});
