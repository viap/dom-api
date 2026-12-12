export interface ApplicationQueryParams {
  domainId?: string;
  formType?: string;
  status?: string;
  assignedTo?: string;
  followup?: 'contact' | 'psychologist';
  limit?: string;
  offset?: string;
  [key: string]: string | string[] | undefined;
}
