const inferStreamType = (value, contentType = '', firstChunk = null) => {
  const url = value instanceof URL ? value : new URL(String(value));
  const mime = String(contentType || '').split(';', 1)[0].trim().toLowerCase();
  const path = url.pathname.toLowerCase();

  if (mime.includes('mpegurl') || /\.(?:m3u8?|m3u)$/i.test(path) || /(?:^|\/)hls\/?$/i.test(path)) return 'hls';
  if (mime.includes('mp2t') || /\.(?:ts|m2ts)$/i.test(path) || /(?:^|\/)ts\/?$/i.test(path)) return 'mpegts';

  if (firstChunk && firstChunk.length >= 1 && firstChunk[0] === 0x47) {
    if (firstChunk.length < 189 || firstChunk[188] === 0x47 || firstChunk[376] === 0x47) return 'mpegts';
  }
  return 'native';
};

module.exports = { inferStreamType };
