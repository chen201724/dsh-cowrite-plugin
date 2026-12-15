export const maxImages = 8
export const maxImageBytes = 16 * 1024 * 1024

export function raster(bytes) {
  const header = String.fromCharCode(...bytes.subarray(0, 32))
  if (header.startsWith('\x89PNG\r\n\x1a\n')) return ['image/png', 'png']
  if (header.startsWith('\xff\xd8\xff')) return ['image/jpeg', 'jpg']
  if (/^GIF8[79]a/.test(header)) return ['image/gif', 'gif']
  if (header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP') return ['image/webp', 'webp']
  if (header.slice(4, 8) === 'ftyp' && /avi[fs]/.test(header)) return ['image/avif', 'avif']
  if (header.startsWith('BM')) return ['image/bmp', 'bmp']
}
