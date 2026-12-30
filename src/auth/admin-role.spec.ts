import { Logger } from '@nestjs/common';
import { EventEmitter } from 'node:events';
import type { EnhancedRequest } from '@/common/types/enhanced-request.interface';
import { Role } from '@/roles/enums/roles.enum';
import { auditAdminRole } from './admin-role';

const requestId = 'c50ebca2-4c07-4c1b-a090-323b307e739c';
function fixture() {
  const response = Object.assign(new EventEmitter(), {
    statusCode: 200,
    writableFinished: false,
    destroyed: false,
  });
  const request = {
    res: response,
    route: { path: '/applications/:id' },
    method: 'PATCH',
    userContext: { userId: 'owner' },
    get: () => requestId,
    body: { note: 'private text' },
  } as unknown as EnhancedRequest;
  const log = jest
    .spyOn(Logger.prototype, 'log')
    .mockImplementation(() => undefined);
  return { request, response, log };
}

afterEach(() => jest.restoreAllMocks());

it.each(['finish', 'close', 'already closed'])(
  'logs a single minimal working-role event on %s',
  (end) => {
    const { request, response, log } = fixture();
    const normal = end === 'finish';
    response.destroyed = end === 'already closed';
    auditAdminRole(request, Role.Editor);
    if (normal) {
      response.statusCode = 403;
      response.writableFinished = true;
      response.emit('finish');
    } else if (end === 'close') {
      response.emit('close');
    }
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(log.mock.calls[0][0])).toEqual({
      event: 'auth.admin_role.mutation',
      actorId: 'owner',
      role: 'editor',
      route: '/applications/:id',
      status: normal ? 403 : 499,
      requestId,
    });
    expect(response.listenerCount('close')).toBe(0);
    expect(response.listenerCount('finish')).toBe(0);
    response.emit('close');
    response.emit('finish');
    expect(log).toHaveBeenCalledTimes(1);
  },
);

it('preserves the completed status when the response already finished', () => {
  const { request, response, log } = fixture();
  response.writableFinished = true;
  response.destroyed = true;
  auditAdminRole(request, Role.User, true);
  expect(log).toHaveBeenCalledTimes(1);
  expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
    event: 'auth.admin_role.issued',
    status: 200,
  });
});
