/**
 * Client-side high efficiency image compressor for service slips & verification photos.
 * Downscales oversized image uploads (e.g. 12MP/5MB photos) to a legible
 * proof image (max 800px dimension, JPEG 0.58 quality, ~35-65KB) to minimize
 * Firestore Enterprise 4 KiB read / 1 KiB write units.
 */
export async function compressProofImage(file: File, maxDimension: number = 800, quality: number = 0.58): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Failed to read image file'));
    reader.onload = (e) => {
      const img = new Image();
      img.onerror = () => reject(new Error('Invalid image format'));
      img.onload = () => {
        let width = img.width;
        let height = img.height;

        if (width > maxDimension || height > maxDimension) {
          if (width > height) {
            height = Math.round((height * maxDimension) / width);
            width = maxDimension;
          } else {
            width = Math.round((width * maxDimension) / height);
            height = maxDimension;
          }
        }

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(e.target?.result as string);
          return;
        }

        // Draw with high quality smoothing
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, width, height);

        let currentQuality = quality;
        let compressedDataUrl = canvas.toDataURL('image/jpeg', currentQuality);
        while (compressedDataUrl.length > 235_000 && currentQuality > 0.25) {
          currentQuality = Math.round((currentQuality - 0.12) * 100) / 100;
          compressedDataUrl = canvas.toDataURL('image/jpeg', Math.max(0.25, currentQuality));
        }
        resolve(compressedDataUrl);
      };
      img.src = e.target?.result as string;
    };
    reader.readAsDataURL(file);
  });
}
