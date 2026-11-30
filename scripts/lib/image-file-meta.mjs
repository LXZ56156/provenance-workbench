/** Read-only image header inspection for downloaded public previews. */
export function imageFileInfo(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return { valid: false, type: null, width: null, height: null, reason: 'too_small' };
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    if (buffer.length < 24 || buffer.subarray(12, 16).toString('ascii') !== 'IHDR') {
      return { valid: false, type: 'image/png', width: null, height: null, reason: 'png_ihdr_missing' };
    }
    const width = buffer.readUInt32BE(16), height = buffer.readUInt32BE(20);
    return { valid: width > 0 && height > 0, type: 'image/png', width, height,
      reason: width > 0 && height > 0 ? null : 'png_zero_dimension' };
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    const size = jpegSize(buffer);
    return { valid: !!size, type: 'image/jpeg', width: size?.width ?? null, height: size?.height ?? null,
      reason: size ? null : 'jpeg_sof_missing' };
  }
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    const size = webpSize(buffer);
    return { valid: true, type: 'image/webp', width: size?.width ?? null, height: size?.height ?? null, reason: null };
  }
  return { valid: false, type: null, width: null, height: null, reason: 'unsupported_magic' };
}

function jpegSize(buffer) {
  let index = 2;
  while (index + 3 < buffer.length) {
    if (buffer[index] !== 0xff) { index++; continue; }
    let marker = buffer[index + 1];
    while (marker === 0xff) { index++; marker = buffer[index + 1]; }
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { index += 2; continue; }
    if (index + 4 > buffer.length) break;
    const length = buffer.readUInt16BE(index + 2);
    if (length < 2 || index + 2 + length > buffer.length) break;
    const isSof = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (isSof && index + 9 <= buffer.length) {
      return { height: buffer.readUInt16BE(index + 5), width: buffer.readUInt16BE(index + 7) };
    }
    index += 2 + length;
  }
  return null;
}

function webpSize(buffer) {
  if (buffer.length < 30) return null;
  const chunk = buffer.subarray(12, 16).toString('ascii');
  if (chunk === 'VP8X') {
    return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) };
  }
  if (chunk === 'VP8 ') {
    // Lossy VP8 frame header: start code 9d 01 2a at 23..25, then 14-bit dimensions.
    if (!(buffer[23] === 0x9d && buffer[24] === 0x01 && buffer[25] === 0x2a)) return null;
    return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L') {
    // Lossless VP8L: 0x2f signature at 20, 14-bit width/height packed at 21..24.
    if (buffer[20] !== 0x2f) return null;
    const bits = buffer.readUInt32LE(21);
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
  }
  return null;
}

export function extensionForImageType(type) {
  if (type === 'image/png') return '.png';
  if (type === 'image/jpeg') return '.jpg';
  if (type === 'image/webp') return '.webp';
  throw new Error(`Unsupported preview image type: ${type}`);
}

export function isStaticPreviewUrl(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) return false;
    const ext = url.pathname.toLowerCase().match(/\.[a-z0-9]+$/)?.[0];
    return ['.jpg', '.jpeg', '.png', '.webp'].includes(ext);
  } catch { return false; }
}
