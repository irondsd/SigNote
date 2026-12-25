import { useRef, useState } from 'react';
import { ImageDown } from 'lucide-react';

import { Button } from '@/components/ui/button';
import s from './NewAuthModal.module.scss';

type ImageDropzoneProps = {
  busy: boolean;
  onImage: (file: File) => void;
};

export function ImageDropzone({ busy, onImage }: ImageDropzoneProps) {
  const [dragging, setDragging] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  return (
    <div
      className={s.dropzone}
      data-dragging={dragging || undefined}
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        const file = e.dataTransfer.files?.[0];
        if (file) onImage(file);
      }}
    >
      <ImageDown size={30} strokeWidth={1.3} />
      <p className={s.dropTitle}>Drop a QR image, or paste a screenshot</p>
      <p className={s.dropHint}>The image is decoded on this device and never uploaded.</p>
      <Button variant="outline" size="sm" onClick={() => fileRef.current?.click()} disabled={busy}>
        Choose an image
      </Button>
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) onImage(file);
          e.target.value = '';
        }}
      />
    </div>
  );
}
