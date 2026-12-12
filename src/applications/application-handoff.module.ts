import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { UsersModule } from '@/users/users.module';
import { PsychologistsModule } from '@/psychologists/psychologists.module';
import { Application, applicationSchema } from './schemas/application.schema';
import { ApplicationHandoffService } from './application-handoff.service';
import {
  TherapyRequest,
  schemaTherapyRequest,
} from '@/therapy-requests/schemas/therapy-request.schema';
import { ApplicationAssignmentDeliveryService } from './application-assignment-delivery.service';
import {
  ApplicationAssignmentDelivery,
  applicationAssignmentDeliverySchema,
} from './schemas/application-assignment-delivery.schema';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Application.name, schema: applicationSchema },
      { name: TherapyRequest.name, schema: schemaTherapyRequest },
      {
        name: ApplicationAssignmentDelivery.name,
        schema: applicationAssignmentDeliverySchema,
      },
    ]),
    UsersModule,
    PsychologistsModule,
  ],
  providers: [ApplicationHandoffService, ApplicationAssignmentDeliveryService],
  exports: [ApplicationHandoffService, ApplicationAssignmentDeliveryService],
})
export class ApplicationHandoffModule {}
