import { Module } from '@nestjs/common';
import { EventRegistrationModule } from '@/events/event-registration.module';
import { MongooseModule } from '@nestjs/mongoose';
import { DomainsModule } from '@/domains/domains.module';
import { EventsModule } from '@/events/events.module';
import { PartnersModule } from '@/partners/partners.module';
import { PeopleModule } from '@/people/people.module';
import { ProgramsModule } from '@/programs/programs.module';
import { UsersModule } from '@/users/users.module';
import { NotificationsModule } from '@/notifications/notifications.module';
import { TelegramContactModule } from '@/telegram-contact/telegram-contact.module';
import { Application, applicationSchema } from './schemas/application.schema';
import {
  ApplicationMessage,
  applicationMessageSchema,
} from './schemas/application-message.schema';
import { ApplicationMessagesController } from './application-messages.controller';
import { ApplicationMessagesService } from './application-messages.service';
import { ApplicationsController } from './applications.controller';
import { ApplicationsService } from './applications.service';
import { ApplicationLifecycleService } from '@/applications/application-lifecycle.service';
import { ApplicationContextResolver } from './application-context-resolver.service';
import {
  ApplicationNotificationRoute,
  applicationNotificationRouteSchema,
} from './notification-routing/schemas/application-notification-route.schema';
import { ApplicationNotificationRoutesController } from './notification-routing/application-notification-routes.controller';
import { ApplicationNotificationRoutesService } from './notification-routing/application-notification-routes.service';
import { ApplicationHandoffModule } from './application-handoff.module';
import {
  ApplicationEditorOperation,
  applicationEditorOperationSchema,
} from './schemas/application-editor-operation.schema';

@Module({
  imports: [
    EventRegistrationModule,
    MongooseModule.forFeature([
      { name: Application.name, schema: applicationSchema },
      {
        name: ApplicationEditorOperation.name,
        schema: applicationEditorOperationSchema,
      },
      { name: ApplicationMessage.name, schema: applicationMessageSchema },
      {
        name: ApplicationNotificationRoute.name,
        schema: applicationNotificationRouteSchema,
      },
    ]),
    DomainsModule,
    ProgramsModule,
    EventsModule,
    PartnersModule,
    PeopleModule,
    UsersModule,
    NotificationsModule,
    TelegramContactModule,
    ApplicationHandoffModule,
  ],
  controllers: [
    ApplicationsController,
    ApplicationMessagesController,
    ApplicationNotificationRoutesController,
  ],
  providers: [
    ApplicationContextResolver,
    ApplicationsService,
    ApplicationLifecycleService,
    ApplicationMessagesService,
    ApplicationNotificationRoutesService,
  ],
  exports: [ApplicationsService],
})
export class ApplicationsModule {}
