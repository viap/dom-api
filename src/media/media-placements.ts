import { PageBlockType } from '@/pages/enums/page-block-type.enum';
import { EntityCollectionEntityType } from '@/pages/enums/entity-collection-entity-type.enum';
import { BlockButtonType } from '@/pages/enums/block-button-type.enum';
import { BlockButton, PageRootBlock } from '@/pages/types/page-block.interface';
import {
  getHeroItemButtons,
  isButtonVisible,
} from '@/pages/utils/block-buttons';
import { MediaPlacement, UsageSegment } from './types/media-usage.interface';

function segment(
  type: UsageSegment['type'],
  index: number,
  label?: string,
): UsageSegment {
  return {
    type,
    position: index + 1,
    ...(typeof label === 'string' && label ? { label } : {}),
  };
}

// Lean reads can include legacy blocks without the arrays required on write.
// Skip malformed entries in place so the editor still sees authored positions.
function forEachEntry<T>(
  values: T[] | undefined,
  visit: (value: T, index: number) => void,
) {
  if (!Array.isArray(values)) return;
  values.forEach((value, index) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      visit(value, index);
    }
  });
}

// Follow authored paths, including hidden ancestors. Dynamic references to an
// entity don't create additional placements of its photo, logo or cover.
export function blockPlacements(
  blocks: PageRootBlock[] = [],
  mediaId: string,
  onHtml?: (content: string, segments: UsageSegment[], hidden: boolean) => void,
): MediaPlacement[] {
  const placements: MediaPlacement[] = [];

  function visit(
    block: PageRootBlock,
    index: number,
    ancestors: UsageSegment[],
    parentHidden: boolean,
    manualCleanup = false,
    buttonDepth = 0,
    manualAllowed = true,
  ) {
    if (block.type === PageBlockType.ApplicationForm) return;
    const path = [...ancestors, segment(block.type, index, block.title)];
    const hidden = parentHidden || block.isVisible === false;
    const add = (leaf: UsageSegment) =>
      placements.push({
        hidden,
        segments: [...path, leaf],
        ...(manualCleanup ? { manualCleanup: true } : {}),
      });

    function visitButton(
      button: BlockButton,
      i: number,
      parent = path,
      itemHidden = false,
    ) {
      if (button?.type === BlockButtonType.Block && button.block) {
        // For buttons on CTA and rich text blocks, cleanupBlockMediaRefs
        // only cleans custom collections. Do not promise automatic removal.
        const retained =
          (block.type === PageBlockType.Cta ||
            block.type === PageBlockType.RichText) &&
          (button.block.type === PageBlockType.Gallery ||
            button.block.type === PageBlockType.RichText);
        visit(
          button.block,
          0,
          [...parent, segment('button', i, button.label)],
          hidden || itemHidden || !isButtonVisible(button),
          retained,
          buttonDepth + 1,
          manualAllowed && buttonDepth === 0,
        );
      }
    }

    switch (block.type) {
      case PageBlockType.Group:
        forEachEntry(block.blocks, (child, i) =>
          visit(
            child,
            i,
            path,
            hidden,
            false,
            buttonDepth,
            manualAllowed &&
              ancestors.length === 0 &&
              buttonDepth === 0 &&
              (child as PageRootBlock).type !== PageBlockType.Group &&
              (child as PageRootBlock).type !== PageBlockType.Hero,
          ),
        );
        break;
      case PageBlockType.RichText:
        if (block.media?.mediaId === mediaId) add({ type: 'image' });
        forEachEntry(block.buttons, (button, i) => visitButton(button, i));
        break;
      case PageBlockType.Cta:
        forEachEntry(block.buttons, (button, i) => visitButton(button, i));
        break;
      case PageBlockType.Gallery:
        forEachEntry(block.items, (item, i) => {
          if (item.mediaId === mediaId) add(segment('image', i, item.title));
        });
        break;
      case PageBlockType.EntityCollection:
        if (block.entityType !== EntityCollectionEntityType.Custom) break;
        forEachEntry(block.customItems, (item, i) => {
          const entry = segment('customItem', i, item.title);
          if (item.mediaId === mediaId) add(entry);
          if (item.button) visitButton(item.button, 0, [...path, entry]);
        });
        break;
      case PageBlockType.Hero:
        if (block.backgroundMedia?.mediaId === mediaId)
          add({ type: 'background' });
        forEachEntry(block.items, (item, i) => {
          const parent = [...path, segment('heroItem', i, item.title)];
          forEachEntry(getHeroItemButtons(item), (button, j) =>
            visitButton(button, j, parent, item.isVisible === false),
          );
        });
        break;
      case PageBlockType.Html:
        if (manualAllowed && typeof block.content === 'string')
          onHtml?.(block.content, path, hidden);
        forEachEntry(block.snippets, (snippet, i) =>
          visitButton(snippet.button, 0, [...path, segment('snippet', i)]),
        );
        break;
    }
  }

  forEachEntry(blocks, (block, i) => visit(block, i, [], false));
  return placements;
}
