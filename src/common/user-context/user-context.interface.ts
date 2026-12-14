import { Role } from '@/roles/enums/roles.enum';

export interface UserContext {
  userId: string;
  roles: Array<Role>;
  authMethod?: 'password' | 'telegram';
  webCredentialVersion?: number;
  clientName?: string;
}
