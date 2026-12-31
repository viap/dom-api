import { TherapyRequestRemindersService } from '@/therapy-requests/therapy-request-reminders.service';
import {
  reminderCapability,
  remindersDueSchema,
  reminderClaimSchema,
  reminderResultSchema,
} from '@/therapy-requests/schemas/joi.therapy-reminder.schema';
import {
  BeforeApplicationShutdown,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { isTrustedApiClient } from '@/auth/utils/client-ip';
import extractApiClientFromHeaders from '@/common/utils/extract-api-client-from-headers';
import { NotificationsService } from '@/notifications/notifications.service';
import { NotificationDocument } from '@/notifications/schemas/notification.schema';
import { ApplicationAssignmentDeliveryService } from '@/applications/application-assignment-delivery.service';
import {
  assignmentCapability,
  assignmentClaimSchema,
  assignmentResultSchema,
  assignmentsDueSchema,
} from '@/applications/schemas/joi.application-assignment-delivery.schema';

// The gateway serves only dom-bot: notification batches carry applicant
// contacts and receipts act on behalf of users. dom-web has no socket client.
// ponytail: in-memory socket set, correct only with a single pm2 fork.
const webSocketPort = process.env.WEBSOCKET_PORT
  ? parseInt(process.env.WEBSOCKET_PORT)
  : 3004;
@WebSocketGateway(webSocketPort, {
  transports: ['websocket'],
  // The bot's get-all-batch payload lists up to 5000 session user ids
  // (~27 bytes each, ~135 KB); see MAX_BOT_CANDIDATES.
  maxHttpBufferSize: 2e5,
  cors: {
    origin: '*',
    credentials: true,
    methods: ['GET', 'POST'],
  },
})
export class WsGateway
  implements OnModuleInit, OnGatewayDisconnect, BeforeApplicationShutdown
{
  private readonly botSockets = new Set<string>();
  private readonly running = new Set<Promise<void>>();
  private stopping = false;
  private readonly reminderSockets = new Set<string>();
  private readonly assignmentSockets = new Set<string>();
  @WebSocketServer()
  server: Server;

  constructor(
    private notificationsService: NotificationsService,
    private readonly assignmentDelivery: ApplicationAssignmentDeliveryService,
    @Optional()
    private readonly reminderDelivery?: TherapyRequestRemindersService,
  ) {}

  onModuleInit() {
    this.server.on('connection', (client: Socket) => {
      const initClient = extractApiClientFromHeaders(client.handshake.headers);

      if (isTrustedApiClient(initClient, 'BOT')) {
        if (this.stopping) {
          // A server disconnect disables automatic reconnection in Socket.IO.
          // A valid bot must be able to reconnect to the replacement process.
          client.conn.close();
          return;
        }
        this.botSockets.add(client.id);
        client.emit('inited', {
          clientId: client.id,
          apiClient: initClient.name,
          capabilities: [assignmentCapability, reminderCapability],
        });
        return;
      }

      client.emit('unauthorized', { message: 'Unauthorized client' });
      client.disconnect(true);
    });
  }

  handleDisconnect(client: Socket) {
    this.botSockets.delete(client.id);
    this.assignmentSockets.delete(client.id);
    this.reminderSockets.delete(client.id);
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.stopping = true;
    await Promise.all(this.running);
  }

  private async runHandler<T, F>(
    fallback: F,
    work: () => Promise<T>,
  ): Promise<T | F> {
    if (this.stopping) return fallback;
    // Register before invoking work, including synchronous failures. Completion
    // tokens never reject; the original handler still returns its own error.
    let finish: () => void;
    const completion = new Promise<void>((resolve) => {
      finish = resolve;
    });
    this.running.add(completion);
    try {
      return await work();
    } finally {
      this.running.delete(completion);
      finish();
    }
  }

  @SubscribeMessage('therapy-reminders/due')
  async remindersDue(
    @ConnectedSocket() client: Socket,
    @MessageBody() input: unknown,
  ) {
    return this.runHandler(false as const, async () => {
      if (!this.botSockets.has(client.id)) return false;
      const { value, error } = remindersDueSchema.validate(input);
      if (error || !value) return false;
      this.reminderSockets.add(client.id);
      return {
        capability: reminderCapability,
        candidates: await this.reminderDelivery.due(value.sessions),
      };
    });
  }

  @SubscribeMessage('therapy-reminders/claim')
  async reminderClaim(
    @ConnectedSocket() client: Socket,
    @MessageBody() input: unknown,
  ) {
    return this.runHandler(false as const, async () => {
      const active = () =>
        this.botSockets.has(client.id) &&
        this.reminderSockets.has(client.id) &&
        !this.stopping;
      if (!active()) return false;
      const { value, error } = reminderClaimSchema.validate(input);
      if (error || !value) return false;
      return (
        (await this.reminderDelivery.claim(
          {
            requestId: value.requestId,
            assignmentRevision: value.assignmentRevision,
            stage: value.stage,
          },
          value.session,
          client.id,
          value.claimId,
          active,
        )) ?? false
      );
    });
  }

  @SubscribeMessage('therapy-reminders/result')
  async reminderResult(
    @ConnectedSocket() client: Socket,
    @MessageBody() input: unknown,
  ) {
    return this.runHandler(false as const, async () => {
      if (
        !this.botSockets.has(client.id) ||
        !this.reminderSockets.has(client.id)
      )
        return false;
      const { value, error } = reminderResultSchema.validate(input);
      if (error || !value) return false;
      return this.reminderDelivery.report(
        {
          requestId: value.requestId,
          assignmentRevision: value.assignmentRevision,
          stage: value.stage,
        },
        value.claimId,
        value.result,
      );
    });
  }

  @SubscribeMessage('application-assignments/due')
  async assignmentsDue(
    @ConnectedSocket() client: Socket,
    @MessageBody() input: unknown,
  ) {
    return this.runHandler(false as const, async () => {
      if (!this.botSockets.has(client.id)) return false;
      const { value, error } = assignmentsDueSchema.validate(input);
      if (error || !value) return false;
      this.assignmentSockets.add(client.id);
      return {
        capability: assignmentCapability,
        candidates: await this.assignmentDelivery.due(value.sessions),
      };
    });
  }

  @SubscribeMessage('application-assignments/claim')
  async assignmentClaim(
    @ConnectedSocket() client: Socket,
    @MessageBody() input: unknown,
  ) {
    return this.runHandler(false as const, async () => {
      if (
        !this.botSockets.has(client.id) ||
        !this.assignmentSockets.has(client.id)
      )
        return false;
      const { value, error } = assignmentClaimSchema.validate(input);
      return error || !value
        ? false
        : (await this.assignmentDelivery.claim(
            value.applicationId,
            value.key,
            value.session,
          )) ?? false;
    });
  }

  @SubscribeMessage('application-assignments/result')
  async assignmentResult(
    @ConnectedSocket() client: Socket,
    @MessageBody() input: unknown,
  ) {
    return this.runHandler(false as const, async () => {
      if (
        !this.botSockets.has(client.id) ||
        !this.assignmentSockets.has(client.id)
      )
        return false;
      const { value, error } = assignmentResultSchema.validate(input);
      return error || !value
        ? false
        : this.assignmentDelivery.report(value.claimId, value.result);
    });
  }

  @SubscribeMessage('notifications/get-all-batch')
  async getAllActiveEventsBatch(
    @ConnectedSocket() client: Socket,
    @MessageBody() data?: { userIds?: Array<string> },
  ): Promise<Array<NotificationDocument | Record<string, unknown>>> {
    return this.runHandler([], async () => {
      if (!this.botSockets.has(client.id)) {
        return [];
      }

      // The bot sends the user ids it has sessions for and gets back, per
      // notification, which of them are eligible by current roles.
      return this.notificationsService.getAllActiveForBot(data?.userIds);
    });
  }

  @SubscribeMessage('notifications/add-received')
  async addReceived(
    @MessageBody()
    data: { notificationId: string; userId?: string },
    @ConnectedSocket() client: Socket,
  ): Promise<boolean> {
    return this.runHandler(false as const, async () => {
      if (!this.botSockets.has(client.id)) {
        return false;
      }

      const notificationId = data?.notificationId;
      const userId = typeof data?.userId === 'string' ? data.userId : undefined;

      // The audience is rechecked against current data in addReceived.
      return userId
        ? this.notificationsService.addReceived(notificationId, userId)
        : false;
    });
  }
}
