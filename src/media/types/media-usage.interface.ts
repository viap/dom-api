import type { EffectiveEventLifecycle } from '@/events/utils/event-lifecycle';
import type { PageStatus } from '@/pages/enums/page-status.enum';
import type { PageBlockType } from '@/pages/enums/page-block-type.enum';

export const ownerKinds = ['page', 'event', 'person', 'partner'] as const;
export type OwnerKind = (typeof ownerKinds)[number];

export interface MediaUsageCursor {
  mediaId: string;
  kind: OwnerKind;
  id: string;
}

export interface UsageSegment {
  type:
    | Exclude<PageBlockType, PageBlockType.ApplicationForm>
    | 'cover'
    | 'photo'
    | 'logo'
    | 'image'
    | 'background'
    | 'heroItem'
    | 'customItem'
    | 'button'
    | 'snippet';
  label?: string;
  position?: number;
}

export interface MediaPlacement {
  hidden: boolean;
  /** The current delete operation leaves this stored reference in place. */
  manualCleanup?: true;
  segments: UsageSegment[];
}

export interface MediaOwner {
  kind: OwnerKind;
  id: string;
  label: string;
  slug?: string;
  domainId?: string;
  status: PageStatus | EffectiveEventLifecycle | 'published' | 'unpublished';
  placements: MediaPlacement[];
}

export interface MediaUsages {
  mediaId: string;
  owners: MediaOwner[];
  nextCursor: string | null;
}
