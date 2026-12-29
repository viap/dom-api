import { ExecutionContext, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { ApplicationsController } from '@/applications/applications.controller';
import { ApplicationMessagesController } from '@/applications/application-messages.controller';
import { ApplicationNotificationRoutesController } from '@/applications/notification-routing/application-notification-routes.controller';
import { AuthController } from '@/auth/auth.controller';
import { EventsController } from '@/events/events.controller';
import { LocationsController } from '@/locations/locations.controller';
import { MediaController } from '@/media/media.controller';
import { MenusController } from '@/menus/menus.controller';
import { PagesController } from '@/pages/pages.controller';
import { PartnersController } from '@/partners/partners.controller';
import { PeopleController } from '@/people/people.controller';
import { ProgramsController } from '@/programs/programs.controller';
import { TherapyRequestAnalyticsController } from '@/therapy-requests/therapy-request-analytics.controller';
import { UsersController } from '@/users/users.controller';
import { Role } from './enums/roles.enum';
import { RolesGuard } from './roles.guard';
import { AdminRoleAccess } from './decorators/admin-role-access.decorator';
import { Roles } from './decorators/role.docorator';

const shared = [
  'GET auth/check-token',
  'GET users/me',
  'PATCH users/me',
  'POST users/me/password',
];
const editor = [
  'GET applications',
  ...[
    'inbox-count',
    'capabilities',
    'coordinator-candidates',
    'coordinator-labels',
    'psychologist-candidates',
    ':id',
    ':id/handoff-summary',
    ':applicationId/messages',
  ].map((path) => 'GET applications/' + path),
  'PATCH applications/:id',
  'POST applications/:applicationId/messages',
  'GET application-notification-routes',
  'GET application-notification-routes/eligible-users',
  ...[
    'events',
    'programs',
    'people',
    'partners',
    'pages',
    'menus',
    'media',
    'locations',
  ].flatMap((root) => [
    'POST ' + root,
    'PATCH ' + root + '/:id',
    'DELETE ' + root + '/:id',
  ]),
  ...['events', 'programs', 'people', 'partners'].flatMap((root) => [
    'GET ' + root + '/admin',
    'POST ' + root + '/admin/bulk',
  ]),
  'GET people/admin/specializations',
  'GET locations',
  'POST locations/bulk',
  'GET menus',
  ...['global', 'all', 'domain', ':id'].map(
    (path) => 'GET pages/admin/' + path,
  ),
  'POST pages/admin/bulk',
  'POST pages/admin/entity-collection/preview',
  'GET media/admin',
  'GET media/admin/folders',
  'GET media/admin/:id/usages',
  'POST media/upload',
];
const accountant = [
  'filters',
  'summary',
  'requests',
  'lifecycle',
  'export',
].map((path) => 'GET therapy-request-analytics/' + path);
const guard = new RolesGuard(new Reflector());
function allowed(controller: Function, handler: Function, activeRole: string) {
  return guard.canActivate({
    getClass: () => controller,
    getHandler: () => handler,
    switchToHttp: () => ({
      getRequest: () => ({ activeRole, user: { roles: [activeRole] } }),
    }),
  } as unknown as ExecutionContext);
}
it.each(Object.values(Role).filter((role) => role !== Role.Admin))(
  'limits %s to the exact HTTP matrix',
  async (role) => {
    const actual: string[] = [];
    for (const controller of [
      AuthController,
      UsersController,
      ApplicationsController,
      ApplicationMessagesController,
      ApplicationNotificationRoutesController,
      EventsController,
      LocationsController,
      MediaController,
      MenusController,
      PagesController,
      PeopleController,
      PartnersController,
      ProgramsController,
      TherapyRequestAnalyticsController,
    ]) {
      for (const name of Object.getOwnPropertyNames(controller.prototype)) {
        const handler = controller.prototype[name];
        const method = Reflect.getMetadata(METHOD_METADATA, handler);
        if (method === undefined || !(await allowed(controller, handler, role)))
          continue;
        const path = [
          Reflect.getMetadata(PATH_METADATA, controller),
          Reflect.getMetadata(PATH_METADATA, handler),
        ]
          .filter((p) => p && p !== '/')
          .join('/')
          .replace(/\(.*?\)/g, '');
        actual.push(RequestMethod[method] + ' ' + path);
      }
    }
    expect(actual.sort()).toEqual(
      [
        ...shared,
        ...(role === Role.Editor
          ? editor
          : role === Role.Accountant
          ? accountant
          : []),
      ].sort(),
    );
  },
);
it('checks method overrides and requires both roles when marked', async () => {
  @Roles(Role.Admin, Role.Editor)
  class Example {
    @AdminRoleAccess() @Roles(Role.Admin) onlyAdmin() {}
    @AdminRoleAccess() @Roles(Role.Editor) onlyEditor() {}
    unmarked() {}
  }
  for (const handler of [
    Example.prototype.onlyAdmin,
    Example.prototype.onlyEditor,
    Example.prototype.unmarked,
  ])
    expect(await allowed(Example, handler, Role.Editor)).toBe(false);
});
it('includes a new server role in both Joi and shared metadata without granting CMS', async () => {
  await jest.isolateModulesAsync(async () => {
    const { Role: roles } = await import('./enums/roles.enum');
    Object.assign(roles, { Manager: 'manager' });
    const { adminRoleSchema } = await import(
      '@/auth/schemas/joi.admin-role.schema'
    );
    const { switchableRoles } = await import('@/auth/admin-role');
    const { ADMIN_ROLE_ACCESS } = await import(
      './decorators/admin-role-access.decorator'
    );
    const { UsersController: Users } = await import('@/users/users.controller');
    expect(switchableRoles).toContain('manager');
    expect(adminRoleSchema.validate({ role: 'manager' }).error).toBeUndefined();
    expect(
      Reflect.getMetadata(ADMIN_ROLE_ACCESS, Users.prototype.getMe),
    ).toContain('manager');
    expect(
      await allowed(
        PagesController,
        PagesController.prototype.findAllAdmin,
        'manager',
      ),
    ).toBe(false);
  });
});
