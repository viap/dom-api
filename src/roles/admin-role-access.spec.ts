import { ExecutionContext, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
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
function allowed(
  controller: object,
  handler: (...args: never[]) => unknown,
  activeRole: string,
  guard = new RolesGuard(new Reflector()),
) {
  return guard.canActivate({
    getClass: () => controller,
    getHandler: () => handler,
    switchToHttp: () => ({
      getRequest: () => ({ activeRole, user: { roles: [activeRole] } }),
    }),
  } as unknown as ExecutionContext);
}
// Nest discovers the actual application graph. Preview mode never starts its
// providers, database connections or queue workers. Load decorators and guard
// together, including when the test adds a role in an isolated Jest registry.
async function discoverRoutes() {
  const { Test } = await import('@nestjs/testing');
  const { ModulesContainer, DiscoveryService, MetadataScanner } = await import(
    '@nestjs/core'
  );
  const { AppModule } = await import('@/app.module');
  const { RolesGuard: Guard } = await import('./roles.guard');
  const { ADMIN_ROLE_ACCESS } = await import(
    './decorators/admin-role-access.decorator'
  );
  const app = await Test.createTestingModule({ imports: [AppModule] }).compile({
    preview: true,
  });
  const discovery = new DiscoveryService(app.get(ModulesContainer));
  const scanner = new MetadataScanner();
  const guard = new Guard(new Reflector());
  const routes: {
    route: string;
    marked: boolean;
    allows: (role: string) => Promise<boolean>;
  }[] = [];
  for (const { metatype: controller } of discovery.getControllers()) {
    for (const name of scanner.getAllMethodNames(controller.prototype)) {
      const handler = controller.prototype[name];
      const method = Reflect.getMetadata(METHOD_METADATA, handler);
      if (method === undefined) continue;
      const prefix = Reflect.getMetadata(PATH_METADATA, controller);
      const suffix = Reflect.getMetadata(PATH_METADATA, handler);
      for (const root of [prefix].flat()) {
        for (const part of [suffix].flat()) {
          const path = [root, part]
            .filter((p) => p && p !== '/')
            .join('/')
            .replace(/\(.*?\)/g, '');
          routes.push({
            route: RequestMethod[method] + ' ' + path,
            marked: Reflect.hasMetadata(ADMIN_ROLE_ACCESS, handler),
            allows: (role: string) => allowed(controller, handler, role, guard),
          });
        }
      }
    }
  }
  return routes;
}

type Routes = Awaited<ReturnType<typeof discoverRoutes>>;
async function accessible(routes: Routes, role: string) {
  const actual: string[] = [];
  for (const { route, allows } of routes)
    if (await allows(role)) actual.push(route);
  return actual.sort();
}

let routes: Routes;
beforeAll(async () => {
  routes = await discoverRoutes();
});
it('marks only the approved routes across the entire application', () => {
  expect(
    routes
      .filter(({ marked }) => marked)
      .map(({ route }) => route)
      .sort(),
  ).toEqual([...shared, ...editor, ...accountant].sort());
});
it.each(Object.values(Role).filter((role) => role !== Role.Admin))(
  'limits %s to the exact HTTP matrix',
  async (role) => {
    expect(await accessible(routes, role)).toEqual(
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
    @AdminRoleAccess() @Roles(Role.Admin) onlyAdmin() {
      return true;
    }
    @AdminRoleAccess() @Roles(Role.Editor) onlyEditor() {
      return true;
    }
    unmarked() {
      return true;
    }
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
    expect(switchableRoles).toContain('manager');
    expect(adminRoleSchema.validate({ role: 'manager' }).error).toBeUndefined();
    const withManager = await discoverRoutes();
    expect(await accessible(withManager, 'manager')).toEqual(
      [...shared].sort(),
    );
  });
});
