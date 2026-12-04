export type AcceptTherapyRequestDto =
  | { mode: 'attach'; expectedVersion: string; clientEntryId: string }
  | { mode: 'separate'; expectedVersion: string };
