import net, { Socket } from 'node:net';
import { mongo } from 'mongoose';

type Command = Record<string, any>;
/** Real Mongo wire proxy. Keeps the upstream alive after the driver's timeout. */
export async function registrationTcpProxy(port: number, listenPort = 0) {
  const sockets = new Set<Socket>();
  let armed: {
    matches: (command: Command) => boolean;
    response: boolean;
    held: () => void;
  };
  let release: (() => void) | undefined;
  let delivered: Promise<void>;
  const observed: string[] = [];
  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    const upstream = net.connect({ host: '127.0.0.1', port });
    let heldRequestId: number | undefined;
    let holding = false;
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('error', () => {
        /* Expected disconnected downstream during fault injection. */
      });
      socket.on('close', () => sockets.delete(socket));
    }
    const frames = (socket: Socket, consume: (frame: Buffer) => void) => {
      let pending = Buffer.alloc(0);
      socket.on('data', (chunk: Buffer) => {
        pending = Buffer.concat([pending, chunk]);
        while (
          pending.length >= 4 &&
          pending.length >= pending.readInt32LE(0)
        ) {
          const length = pending.readInt32LE(0);
          if (length < 16) throw new Error('Invalid Mongo frame');
          const frame = pending.subarray(0, length);
          pending = pending.subarray(length);
          consume(frame);
        }
      });
    };
    let matched: typeof armed;
    let deliveredResolve: () => void;
    frames(client, (frame) => {
      const command =
        frame.readInt32LE(12) === 2013 && frame[20] === 0
          ? mongo.BSON.deserialize(
              frame.subarray(21, 21 + frame.readInt32LE(21)),
            )
          : undefined;
      if (command) observed.push(Object.keys(command)[0]);
      if (armed && command && armed.matches(command)) {
        matched = armed;
        armed = undefined;
        heldRequestId = frame.readInt32LE(4);
        holding = true;
        delivered = new Promise((resolve) => {
          deliveredResolve = resolve;
        });
        if (!matched.response) {
          release = () => {
            holding = false;
            upstream.write(frame);
          };
          matched.held();
          return;
        }
      }
      upstream.write(frame);
    });
    frames(upstream, (frame) => {
      const targeted =
        heldRequestId !== undefined && frame.readInt32LE(8) === heldRequestId;
      const forward = () => {
        if (!client.destroyed && client.writable) client.write(frame);
        else if (targeted) upstream.destroy();
        if (targeted) deliveredResolve();
      };
      if (targeted && matched?.response && holding) {
        release = () => {
          holding = false;
          forward();
        };
        matched.held();
      } else forward();
    });
    client.on('end', () => {
      if (!holding && heldRequestId === undefined) upstream.end();
    });
    upstream.on('end', () => {
      if (!holding) client.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  return {
    port: (server.address() as net.AddressInfo).port,
    arm(matches: (command: Command) => boolean, response = false) {
      if (armed || release) throw new Error('Proxy already armed');
      return new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () =>
            reject(new Error('A5 intercept missing: ' + observed.join(','))),
          8000,
        );
        armed = {
          matches,
          response,
          held: () => {
            clearTimeout(timeout);
            resolve();
          },
        };
      });
    },
    async release() {
      if (!release) throw new Error('Expected command was not intercepted');
      const deliver = release;
      release = undefined;
      deliver();
      await delivered;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
