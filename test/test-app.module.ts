import { MiddlewareConsumer, Module, RequestMethod } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ThrottlerModule } from '@nestjs/throttler';
import { ApiClientsModule } from '../src/api-clients/api-clients.module';
import { AppController } from '../src/app.controller';
import { AppService } from '../src/app.service';
import { APP_GUARD_PROVIDERS } from '../src/common/guards/app-guards';
import { AuthModule } from '../src/auth/auth.module';
import { BookingSystemModule } from '../src/booking-system/booking-system.module';
import { SanitizationMiddleware } from '../src/common/middleware/sanitization.middleware';
import { NotificationsModule } from '../src/notifications/notifications.module';
import { PsychologistsModule } from '../src/psychologists/psychologists.module';
import { RolesModule } from '../src/roles/roles.module';
import { TherapyRequestsModule } from '../src/therapy-requests/therapy-requests.module';
import { TherapySessionsModule } from '../src/therapy-sessions/therapy-sessions.module';
import { UsersModule } from '../src/users/users.module';

// Empty Mongo and Mongoose scans for guard tests that start the real
// background services without connecting to a database.
export const emptyCursor = {
  batchSize() {
    return this;
  },
  cursor() {
    return this;
  },
  async *[Symbol.asyncIterator]() {
    yield* [];
  },
  close: async () => undefined,
  sort() {
    return this;
  },
  limit() {
    return this;
  },
  lean() {
    return this;
  },
  exec: async () => [],
  toArray: async () => [],
};

@Module({
  imports: [
    ConfigModule.forRoot({
      ignoreEnvFile: true,
      isGlobal: true,
    }),
    ThrottlerModule.forRoot([{ ttl: 60000, limit: 300 }]),
    // No MongoDB connection - will be mocked in test setup
    UsersModule,
    AuthModule,
    ApiClientsModule,
    RolesModule,
    PsychologistsModule,
    TherapySessionsModule,
    TherapyRequestsModule,
    // WsModule excluded to avoid WebSocket port conflicts
    NotificationsModule,
    BookingSystemModule,
  ],
  controllers: [AppController],
  providers: [AppService, ...APP_GUARD_PROVIDERS],
})
export class TestAppModule {
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply(SanitizationMiddleware)
      .forRoutes({ path: '*', method: RequestMethod.ALL });
  }
}
