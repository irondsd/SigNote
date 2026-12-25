import { FileAttachmentView } from '../FileAttachmentView';
import { createAttachmentNode } from './createAttachmentNode';

export const FileAttachmentNode = createAttachmentNode({
  name: 'fileAttachment',
  htmlType: 'file-attachment',
  view: FileAttachmentView,
});
