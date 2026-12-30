import { AssignmentSelection } from '@/therapy-requests/therapy-request-assignment';
import { Contact } from '@/common/schemas/contact.schema';

export class UpdateTherapyRequestDto implements Partial<AssignmentSelection> {
  readonly expectedAssignmentRevision?: number | null;
  readonly expectedCourseVersion?: string;
  readonly expectedOwner?: string | null;
  readonly context?: 'personal' | 'general';
  readonly name?: string;
  readonly descr?: string;
  readonly user?: string;
  readonly psychologist?: string;
  readonly contacts?: Array<Contact>;
}
