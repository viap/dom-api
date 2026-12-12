import { Module } from '@nestjs/common';
import { WsGateway } from './ws.gateway';
import { NotificationsModule } from '@/notifications/notifications.module';
import { ApplicationHandoffModule } from '@/applications/application-handoff.module';

@Module({
  providers: [WsGateway],
  imports: [NotificationsModule, ApplicationHandoffModule],
})
export class WsModule {}
