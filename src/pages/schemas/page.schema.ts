import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import mongoose, { Document } from 'mongoose';
import { PageStatus } from '../enums/page-status.enum';
import {
  applicationFormBlockSchema,
  ctaBlockSchema,
  entityCollectionBlockSchema,
  galleryBlockSchema,
  groupBlockSchema,
  heroBlockSchema,
  htmlBlockSchema,
  pageRootBlockBaseSchema,
  richTextBlockSchema,
} from './page-block.schema';
import { PageBlockType } from '../enums/page-block-type.enum';

export type PageDocument = Page &
  Document & { createdAt: Date; updatedAt: Date };

@Schema({ timestamps: true })
export class Page {
  @Prop({ type: mongoose.Schema.Types.ObjectId, ref: 'Domain' })
  domainId?: mongoose.Types.ObjectId;

  @Prop({ required: true, trim: true })
  slug: string;

  @Prop({ required: true, trim: true })
  title: string;

  @Prop({
    required: true,
    enum: Object.values(PageStatus),
    default: PageStatus.Draft,
  })
  status: PageStatus;

  @Prop({ required: true, default: false })
  isHomepage: boolean;

  @Prop({ required: true, default: true })
  isTitleVisible: boolean;

  @Prop({ type: mongoose.Schema.Types.Mixed })
  seo?: Record<string, string>;

  // Isolated clone base so registering `group` below stays page-only (§9).
  @Prop({ type: [pageRootBlockBaseSchema], default: [] })
  blocks: unknown[];

  @Prop({ required: true, default: 1 })
  schemaVersion: number;
}

export const pageSchema = SchemaFactory.createForClass(Page);
const blocksPath = pageSchema.path(
  'blocks',
) as mongoose.Schema.Types.DocumentArray;

blocksPath.discriminator(PageBlockType.RichText, richTextBlockSchema);
blocksPath.discriminator(
  PageBlockType.EntityCollection,
  entityCollectionBlockSchema,
);
blocksPath.discriminator(PageBlockType.Hero, heroBlockSchema);
blocksPath.discriminator(PageBlockType.Cta, ctaBlockSchema);
blocksPath.discriminator(PageBlockType.Gallery, galleryBlockSchema);
blocksPath.discriminator(
  PageBlockType.ApplicationForm,
  applicationFormBlockSchema,
);
blocksPath.discriminator(PageBlockType.Html, htmlBlockSchema);
// Group is page-only: registered here, NOT on domain-event.schema.ts (§9).
blocksPath.discriminator(PageBlockType.Group, groupBlockSchema);

pageSchema.index({ 'blocks.media.mediaId': 1 }, { sparse: true });
pageSchema.index({ 'blocks.backgroundMedia.mediaId': 1 }, { sparse: true });
pageSchema.index({ 'blocks.items.mediaId': 1 }, { sparse: true });
pageSchema.index({ 'blocks.customItems.mediaId': 1 }, { sparse: true });
pageSchema.index({ 'blocks.buttons.block.media.mediaId': 1 }, { sparse: true });
pageSchema.index({ 'blocks.buttons.block.items.mediaId': 1 }, { sparse: true });
pageSchema.index(
  { 'blocks.buttons.block.customItems.mediaId': 1 },
  { sparse: true },
);
pageSchema.index(
  { 'blocks.items.button.block.customItems.mediaId': 1 },
  { sparse: true },
);
pageSchema.index(
  { 'blocks.items.button.block.media.mediaId': 1 },
  { sparse: true },
);
pageSchema.index(
  { 'blocks.items.button.block.items.mediaId': 1 },
  { sparse: true },
);
pageSchema.index(
  { 'blocks.customItems.button.block.customItems.mediaId': 1 },
  { sparse: true },
);
pageSchema.index(
  { 'blocks.customItems.button.block.media.mediaId': 1 },
  { sparse: true },
);
pageSchema.index(
  { 'blocks.customItems.button.block.items.mediaId': 1 },
  { sparse: true },
);
pageSchema.index(
  { 'blocks.snippets.button.block.media.mediaId': 1 },
  { sparse: true },
);
pageSchema.index(
  { 'blocks.snippets.button.block.items.mediaId': 1 },
  { sparse: true },
);
pageSchema.index(
  { 'blocks.snippets.button.block.customItems.mediaId': 1 },
  { sparse: true },
);
// Nested Group child media paths — without these the media-cleanup $or (which
// queries them) can't use any index and falls back to a full collection scan.
pageSchema.index({ 'blocks.blocks.media.mediaId': 1 }, { sparse: true });
pageSchema.index({ 'blocks.blocks.items.mediaId': 1 }, { sparse: true });
pageSchema.index({ 'blocks.blocks.customItems.mediaId': 1 }, { sparse: true });
pageSchema.index(
  { 'blocks.blocks.buttons.block.media.mediaId': 1 },
  { sparse: true },
);
pageSchema.index(
  { 'blocks.blocks.buttons.block.items.mediaId': 1 },
  { sparse: true },
);
pageSchema.index(
  { 'blocks.blocks.buttons.block.customItems.mediaId': 1 },
  { sparse: true },
);
pageSchema.index(
  {
    'blocks.blocks.customItems.button.block.customItems.mediaId': 1,
  },
  { sparse: true },
);
pageSchema.index(
  { 'blocks.blocks.customItems.button.block.media.mediaId': 1 },
  { sparse: true },
);
pageSchema.index(
  { 'blocks.blocks.customItems.button.block.items.mediaId': 1 },
  { sparse: true },
);
pageSchema.index(
  { 'blocks.blocks.snippets.button.block.media.mediaId': 1 },
  { sparse: true },
);
pageSchema.index(
  { 'blocks.blocks.snippets.button.block.items.mediaId': 1 },
  { sparse: true },
);
pageSchema.index(
  { 'blocks.blocks.snippets.button.block.customItems.mediaId': 1 },
  { sparse: true },
);
pageSchema.index({ slug: 1 }, { unique: true });
pageSchema.index({ domainId: 1, status: 1, updatedAt: -1 });
pageSchema.index(
  { domainId: 1, isHomepage: 1 },
  {
    unique: true,
    partialFilterExpression: {
      isHomepage: true,
      domainId: { $exists: true },
    },
  },
);
pageSchema.index(
  { isHomepage: 1 },
  {
    unique: true,
    partialFilterExpression: {
      isHomepage: true,
      domainId: { $exists: false },
    },
  },
);

pageSchema.index(
  { 'blocks.items.buttons.block.customItems.mediaId': 1 },
  { sparse: true },
);
pageSchema.index(
  { 'blocks.items.buttons.block.media.mediaId': 1 },
  { sparse: true },
);
pageSchema.index(
  { 'blocks.items.buttons.block.items.mediaId': 1 },
  { sparse: true },
);
