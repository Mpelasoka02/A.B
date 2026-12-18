import sharp from 'sharp';

const size = 220;
const strength = 0.12;
const { data, info } = await sharp('public/logo.jpg')
  .resize(size, size, { fit: 'cover', position: 'centre' })
  .greyscale()
  .ensureAlpha()
  .raw()
  .toBuffer({ resolveWithObject: true });

for (let i = 0; i < data.length; i += info.channels) {
  const grey = data[i];
  data[i] = 31;
  data[i + 1] = 26;
  data[i + 2] = 23;
  data[i + 3] = Math.round((255 - grey) * strength);
}

await sharp(data, { raw: { width: info.width, height: info.height, channels: info.channels } })
  .png({ compressionLevel: 9 })
  .toFile('public/logo-watermark.png');

console.log('Wrote public/logo-watermark.png');
