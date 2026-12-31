export const compressDataUrlImage = (
  dataUrl: string,
  maxWidth = 1024,
  quality = 0.78,
  squareCrop = false
): Promise<string> => {
  return new Promise((resolve) => {
    if (!dataUrl || !dataUrl.startsWith('data:image/')) {
      resolve(dataUrl);
      return;
    }

    const img = new Image();
    img.onload = () => {
      try {
        const srcW = img.width;
        const srcH = img.height;

        if (squareCrop && srcW > 0 && srcH > 0) {
          const side = Math.min(srcW, srcH);
          const sx = Math.round((srcW - side) / 2);
          const sy = Math.round((srcH - side) / 2);
          const targetSide = Math.min(side, maxWidth);
          const canvas = document.createElement('canvas');
          canvas.width = targetSide;
          canvas.height = targetSide;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            resolve(dataUrl);
            return;
          }
          ctx.drawImage(img, sx, sy, side, side, 0, 0, targetSide, targetSide);
          resolve(canvas.toDataURL('image/jpeg', quality));
          return;
        }

        let width = srcW;
        let height = srcH;
        if (width > maxWidth) {
          height = Math.round((height * maxWidth) / width);
          width = maxWidth;
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(dataUrl);
          return;
        }
        ctx.drawImage(img, 0, 0, width, height);
        const compressed = canvas.toDataURL('image/jpeg', quality);
        resolve(compressed.length < dataUrl.length ? compressed : dataUrl);
      } catch {
        resolve(dataUrl);
      }
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
};

export const readFileAsCompressedDataUrl = (
  file: File,
  maxWidth = 1024,
  quality = 0.78,
  squareCrop = false
): Promise<string> => {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = async () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      if (!result) {
        resolve('');
        return;
      }
      if (!file.type.startsWith('image/')) {
        resolve(result);
        return;
      }
      const compressed = await compressDataUrlImage(result, maxWidth, quality, squareCrop);
      resolve(compressed);
    };
    reader.onerror = () => reject(reader.error || new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
};

