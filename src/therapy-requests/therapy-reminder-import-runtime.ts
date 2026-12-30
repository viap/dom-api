import { Injectable, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { getModelToken } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { ApplicationHandoffService } from '@/applications/application-handoff.service';
import {
  Application,
  applicationSchema,
} from '@/applications/schemas/application.schema';
import {
  TherapyRequest,
  schemaTherapyRequest,
} from '@/therapy-requests/schemas/therapy-request.schema';
import { TherapyRequestClock } from '@/therapy-requests/therapy-request-clock';
import { User, userSchema } from '@/users/schemas/user.schema';
import { UsersService } from '@/users/users.service';
import {
  Psychologist,
  psychologistSchema,
} from '@/psychologists/schemas/psychologist.schema';
import { PsychologistsService } from '@/psychologists/psychologists.service';

// A narrow command context: no AppModule, workers, senders, controllers,
// migrations, config-file loading, autoCreate or automatic index creation.
@Injectable()
class OfflineHandoff extends ApplicationHandoffService {
  onApplicationBootstrap() {
    // Offline imports deliberately do not start the handoff sweep.
  }
}
@Module({})
class OfflineReminderModule {}
export async function offlineReminderRuntime(connection: Connection) {
  const definitions = [
    { name: Application.name, schema: applicationSchema },
    { name: TherapyRequest.name, schema: schemaTherapyRequest },
    { name: User.name, schema: userSchema },
    { name: Psychologist.name, schema: psychologistSchema },
  ];
  const context = await NestFactory.createApplicationContext(
    {
      module: OfflineReminderModule,
      providers: [
        ...definitions.map(({ name, schema }) => ({
          provide: getModelToken(name),
          useValue: connection.models[name] ?? connection.model(name, schema),
        })),
        ConfigService,
        TherapyRequestClock,
        UsersService,
        PsychologistsService,
        { provide: ApplicationHandoffService, useClass: OfflineHandoff },
      ],
    },
    { logger: false },
  );
  return {
    handoffs: context.get(ApplicationHandoffService),
    close: () => context.close(),
  };
}
