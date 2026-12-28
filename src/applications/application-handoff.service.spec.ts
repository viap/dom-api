import { Test } from '@nestjs/testing';
import { getModelToken } from '@nestjs/mongoose';
import { ConfigService } from '@nestjs/config';
import { ApplicationHandoffService } from './application-handoff.service';
import { Application } from './schemas/application.schema';
import { TherapyRequest } from '@/therapy-requests/schemas/therapy-request.schema';
import { UsersService } from '@/users/users.service';
import { PsychologistsService } from '@/psychologists/psychologists.service';
import { terminalEditorError } from './application-write-attempt';

describe('ApplicationHandoffService: исправления ревью', () => {
  let service: ApplicationHandoffService;
  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [
        ApplicationHandoffService,
        { provide: getModelToken(Application.name), useValue: {} },
        { provide: getModelToken(TherapyRequest.name), useValue: {} },
        { provide: UsersService, useValue: {} },
        { provide: PsychologistsService, useValue: {} },
        { provide: ConfigService, useValue: { get: () => 'false' } },
      ],
    }).compile();
    service = module.get(ApplicationHandoffService);
  });

  it('выключенное назначение возвращает единый терминальный код 503', async () => {
    const row: any = { formType: 'specialist_request', status: 'new' };
    const command: any = { handoff: { action: 'assign' }, handoffRevision: 0 };
    const failure = await service
      .planSave(row, row, command, 'actor', 'operation', new Date())
      .catch((error) => error);
    expect(failure.getResponse()).toEqual({
      statusCode: 503,
      code: 'application_assignments_disabled',
      message: 'application_assignments_disabled',
      retryable: false,
    });
    expect(terminalEditorError(failure)).toBe(
      'application_assignments_disabled',
    );
  });

  it.each(['sweep', 'command'])(
    'shutdown waits for %s independently',
    async (last) => {
      let releaseSweep: () => void;
      let releaseCommand: () => void;
      (service as any).sweep = new Promise<void>((resolve) => {
        releaseSweep = resolve;
      });
      (service as any).running.set(
        'operation',
        new Promise<void>((resolve) => {
          releaseCommand = resolve;
        }),
      );
      let stopped = false;
      const stopping = service.beforeApplicationShutdown().then(() => {
        stopped = true;
      });
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(stopped).toBe(false);
        if (last === 'command') releaseSweep();
        else releaseCommand();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(stopped).toBe(false);
        releaseSweep();
        releaseCommand();
        await stopping;
        await service.onApplicationShutdown();
        expect(stopped).toBe(true);
      } finally {
        releaseSweep();
        releaseCommand();
        await stopping;
      }
    },
  );
});
