import { ImageAttachmentView } from '../ImageAttachmentView';
import { createAttachmentNode } from './createAttachmentNode';

export const ImageAttachmentNode = createAttachmentNode({
  name: 'imageAttachment',
  htmlType: 'image-attachment',
  view: ImageAttachmentView,
});
