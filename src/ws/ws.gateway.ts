import { OnModuleInit } from '@nestjs/common';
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
const botSockets = new Set<string>();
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
export class WsGateway implements OnModuleInit, OnGatewayDisconnect {
  private readonly assignmentSockets = new Set<string>();
  @WebSocketServer()
  server: Server;

  constructor(
    private notificationsService: NotificationsService,
    private readonly assignmentDelivery: ApplicationAssignmentDeliveryService,
  ) {}

  onModuleInit() {
    this.server.on('connection', (client: Socket) => {
      const initClient = extractApiClientFromHeaders(client.handshake.headers);

      if (isTrustedApiClient(initClient, 'BOT')) {
        botSockets.add(client.id);
        client.emit('inited', {
          clientId: client.id,
          apiClient: initClient.name,
          capabilities: [assignmentCapability],
        });
        return;
      }

      client.emit('unauthorized', { message: 'Unauthorized client' });
      client.disconnect(true);
    });
  }

  handleDisconnect(client: Socket) {
    botSockets.delete(client.id);
    this.assignmentSockets.delete(client.id);
  }

  @SubscribeMessage('application-assignments/due')
  async assignmentsDue(
    @ConnectedSocket() client: Socket,
    @MessageBody() input: unknown,
  ) {
    if (!botSockets.has(client.id)) return false;
    const { value, error } = assignmentsDueSchema.validate(input);
    if (error || !value) return false;
    this.assignmentSockets.add(client.id);
    return {
      capability: assignmentCapability,
      candidates: await this.assignmentDelivery.due(value.sessions),
    };
  }

  @SubscribeMessage('application-assignments/claim')
  async assignmentClaim(
    @ConnectedSocket() client: Socket,
    @MessageBody() input: unknown,
  ) {
    if (!botSockets.has(client.id) || !this.assignmentSockets.has(client.id))
      return false;
    const { value, error } = assignmentClaimSchema.validate(input);
    return error || !value
      ? false
      : (await this.assignmentDelivery.claim(
          value.applicationId,
          value.key,
          value.session,
        )) ?? false;
  }

  @SubscribeMessage('application-assignments/result')
  async assignmentResult(
    @ConnectedSocket() client: Socket,
    @MessageBody() input: unknown,
  ) {
    if (!botSockets.has(client.id) || !this.assignmentSockets.has(client.id))
      return false;
    const { value, error } = assignmentResultSchema.validate(input);
    return error || !value
      ? false
      : this.assignmentDelivery.report(value.claimId, value.result);
  }

  @SubscribeMessage('notifications/get-all-batch')
  async getAllActiveEventsBatch(
    @ConnectedSocket() client: Socket,
    @MessageBody() data?: { userIds?: Array<string> },
  ): Promise<Array<NotificationDocument | Record<string, unknown>>> {
    if (!botSockets.has(client.id)) {
      return [];
    }

    // The bot sends the user ids it has sessions for and gets back, per
    // notification, which of them are eligible by current roles.
    return this.notificationsService.getAllActiveForBot(data?.userIds);
  }

  @SubscribeMessage('notifications/add-received')
  async addReceived(
    @MessageBody()
    data: { notificationId: string; userId?: string },
    @ConnectedSocket() client: Socket,
  ): Promise<boolean> {
    if (!botSockets.has(client.id)) {
      return false;
    }

    const notificationId = data?.notificationId;
    const userId = typeof data?.userId === 'string' ? data.userId : undefined;

    // The audience is rechecked against current data in addReceived.
    return userId
      ? this.notificationsService.addReceived(notificationId, userId)
      : false;
  }
}
