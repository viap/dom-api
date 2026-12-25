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
  manualReferences?: ManualReference[];
}

export interface MediaUsages {
  mediaId: string;
  owners: MediaOwner[];
  nextCursor: string | null;
}

export type MediaVariant = 'content' | 'thumbnail';
export interface HtmlImageReference {
  kind: 'htmlImage';
  segments: UsageSegment[];
  hidden: boolean;
  variant: MediaVariant;
  imagePositions: number[];
}
export interface SeoReference {
  kind: 'seo';
  field: string | null;
  classification: 'ogImage' | 'canonical' | 'notEmitted' | 'meta';
  variant: MediaVariant;
}
export type ManualReference = HtmlImageReference | SeoReference;
export interface MediaDomainUsage {
  id: string;
  title: string;
  slug: string;
  isActive: boolean;
  manualReferences: SeoReference[];
}
export interface ManualMediaUsages extends MediaUsages {
  coverage: 'manual-v1';
  domainScope: 'all' | 'activeOnly' | 'notApplicable';
  domains?: MediaDomainUsage[];
}
