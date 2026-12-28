import { Module } from '@nestjs/common';
import { EventRegistrationService } from '@/events/event-registration.service';

@Module({
  providers: [EventRegistrationService],
  exports: [EventRegistrationService],
})
export class EventRegistrationModule {}
